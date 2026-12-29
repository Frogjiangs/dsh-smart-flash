import assert from 'node:assert/strict'
import { createSseParser } from '../../../../../subscription/harness/sse.mjs'
import {
  GeminiCodecError, decodeGeminiRequest, decodeGeminiCountInput,
  createGeminiStreamEncoder, aggregateGeminiResponse,
} from '../../../../../subscription/harness/gemini-generate.mjs'
import { first, second, model, path } from './gemini-cli.fixture.mjs'

const text = text => ({ text })
const entry = (role, ...parts) => ({ role, parts })
const call = (name, id, args) => ({ functionCall: { name, id, args } })
const result = (name, id, response = { output: true }) => ({ functionResponse: { name, id, response } })
const contents = [{ parts: [text('Hello')] }]
const decode = fields => decodeGeminiRequest({ model, contents, ...fields })
const tools = [{ functionDeclarations: [{ name: 'a' }, { name: 'b' }] }, { functionDeclarations: [{ name: 'c' }] }]
const toolConfig = (mode, allowedFunctionNames) => ({ functionCallingConfig: { mode, allowedFunctionNames } })
const rejects = (fn, code) => assert.throws(fn, e => {
  assert.ok(e instanceof GeminiCodecError)
  assert.equal(e.status, 400)
  assert.equal(e.type, 'invalid_request_error')
  assert.match(e.code, /^[A-Z_]+$/)
  assert.doesNotMatch(e.message, /SENTINEL/)
  if (code) assert.equal(e.code, code)
  return true
})

export function registerDecode(test) {
  test('accepts the normalized path model or a direct path context, rejects conflicts and copies trusted fields only', () => {
    const session = Object.freeze({ id: 'session', scope: 'fixture', generation: 2, source: 'gateway',
      subscriptionOnly: true, unattended: false, background: false })
    const ctx = { session, requestId: 'req-1', step: 'one', deadline: 123, pathModel: model, purpose: 'SENTINEL', headers: { authorization: 'SENTINEL' } }
    const turn = decodeGeminiRequest({ contents }, ctx)
    assert.deepEqual(turn, {
      session, requestId: 'req-1', step: 'one', deadline: 123, wire: 'gemini', model, tools: [],
      controls: { stream: false }, messages: [{ role: 'user', blocks: [{ kind: 'text', value: 'Hello' }] }],
    })
    assert.equal(turn.session, session)
    assert.equal(decode({ stream: true }).controls.stream, true)
    rejects(() => decodeGeminiRequest({ contents, model: 'SENTINEL' }, ctx), 'INVALID_MODEL')
    for (const body of [null, {}, { contents }, { contents, model: ' ' }, { model, contents, stream: 1 }]) {
      rejects(() => decodeGeminiRequest(body))
    }
  })

  // Chat APIs want every answer of a tool right after its call, so what the user says next to them comes behind.
  test('keeps system parts and source message boundaries, and puts the tool results of a message first', () => {
    const systemInstruction = entry('user', text('first'), text('second'))
    const response = { result: { value: 2 }, extra: [1, 'ok'] }
    const turn = decode({ systemInstruction, contents: [
      entry('user', text('ask')), entry('model', text('calling'), call('a', 'A'), call('b', 'B'), call('c', 'C')),
      entry('user', text('before'), result('b', 'B', response), result('a'), text('after'), result('c')),
      entry('user', text('again')),
    ] })
    assert.deepEqual(turn.messages.map(m => m.role), ['system', 'user', 'assistant', 'tool', 'user', 'user'])
    assert.deepEqual(turn.messages[0].blocks, [{ kind: 'text', value: 'first' }, { kind: 'text', value: 'second' }])
    assert.deepEqual(turn.messages[2].blocks.map(b => b.kind), ['text', 'call', 'call', 'call'])
    assert.deepEqual(turn.messages[3].blocks.slice(0, 2), [
      { kind: 'result', id: 'B', name: 'b', value: response },
      { kind: 'result', id: 'A', name: 'a', value: { output: true } },
    ])
    assert.deepEqual(turn.messages[3].blocks.map(b => b.id), ['B', 'A', 'C'])
    assert.deepEqual(turn.messages[4].blocks.map(b => b.value), ['before', 'after'])
    assert.deepEqual(turn.tools, [])
  })

  test('mints stable index-based IDs avoiding later explicit IDs and consumes legacy results by unique name', () => {
    const request = { contents: [
      entry('user', text('q')), entry('model', call('f'), call('g', 'gemini_1_0'), call('h', 'gemini_1_0_')),
      entry('function', result('h'), result('g'), result('f')),
    ] }
    const turn = decode(request)
    assert.deepEqual(decode(request), turn)
    assert.deepEqual(turn.messages[1].blocks[0], { kind: 'call', name: 'f', id: 'gemini_1_0__', value: {} })
    assert.deepEqual(turn.messages[2].blocks.map(b => b.id), ['gemini_1_0_', 'gemini_1_0', 'gemini_1_0__'])
  })

  test('pairs parallel same-name calls by ID, allowing name-only matching after one is consumed', () => {
    const calls = entry('model', call('read', 'a'), call('read', 'b'))
    const replay = (...parts) => decode({ contents: [calls, entry('user', ...parts)] })
    assert.deepEqual(replay(result('read', 'b'), result('read')).messages[1].blocks.map(b => b.id), ['b', 'a'])
    for (const parts of [[result('read')], [result('read', 'bad')], [result('other', 'a')],
      [result('read', 'a'), result('read', 'a')], [result('read', 'a', [])]]) {
      rejects(() => replay(...parts), 'UNMATCHED_TOOL_RESULT')
    }
    rejects(() => decode({ contents: [calls, entry('user', result('read', 'a')), entry('model', call('read', 'a'))] }), 'INVALID_CALL_ID')
    rejects(() => decode({ contents: [entry('user', result('unknown'))] }), 'UNMATCHED_TOOL_RESULT')
  })

  test('rejects malformed content, unsupported roles, misplaced payloads and incomplete argument forms', () => {
    for (const bad of [null, [], [null], [{}], [entry('user')], [entry('assistant', text('bad'))],
      [entry('function', text('bad'))], [entry('model', result('f'))], [entry('user', call('f'))],
      [entry('user', null)], [entry('user', {})], [entry('user', { text: false })],
      [entry('model', call('f', ''))], [entry('model', call('f', 'a', 'bad'))],
      [entry('model', call('f', 'a', null))], [entry('model', call('', 'a', {}))],
      [entry('model', { functionCall: { name: 'f', partialArgs: [] } })],
      [entry('model', { ...text('bad'), ...call('f') })], [{ parts: [call('f')] }],
      [...contents, entry('user', text('more'))]]) {
      rejects(() => decode({ contents: bad }))
    }
    for (const systemInstruction of [null, {}, entry('model', call('f')), entry('user', result('f'))]) {
      rejects(() => decode({ systemInstruction }))
    }
  })

  test('explicitly rejects media, execution, search, caching, safety and unreplayable thinking with static errors', () => {
    for (const key of ['cachedContent', 'safetySettings', 'safetyOverrides', 'provider', 'session', 'apiKey', 'SENTINEL']) {
      rejects(() => decode({ [key]: 'SENTINEL' }), 'UNSUPPORTED_PARAMETER')
    }
    for (const key of ['googleSearch', 'googleSearchRetrieval', 'codeExecution', 'urlContext']) {
      rejects(() => decode({ tools: [{ ...tools[0], [key]: {} }] }), 'UNSUPPORTED_TOOL')
    }
    for (const part of [{ inlineData: { data: 'SENTINEL' } }, { fileData: {} }, { executableCode: {} },
      { codeExecutionResult: {} }, { thought: true, text: 'SENTINEL' }]) {
      rejects(() => decode({ contents: [entry('model', part)] }))
    }
    rejects(() => decode({ contents: [entry('model', { ...call('f'), thoughtSignature: 'SENTINEL' })] }), 'UNSUPPORTED_THOUGHT_SIGNATURE')
    for (const thinkingConfig of [{ includeThoughts: true, thinkingBudget: 8192 }, { thinkingBudget: -1 },
      { includeThoughts: true, thinkingLevel: 'HIGH' }]) {
      rejects(() => decode({ generationConfig: { thinkingConfig } }), 'UNSUPPORTED_THINKING')
    }
    for (const generationConfig of [{ responseLogprobs: true }, { seed: 1 }]) {
      rejects(() => decode({ generationConfig }), 'UNSUPPORTED_GENERATION_CONFIG')
    }
    rejects(() => decode({ generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } }), 'UNSUPPORTED_MODALITY')
  })

  test('accepts chat-base and disabled thinkingConfig without inventing controls, and rejects active or malformed forms', () => {
    for (const thinkingConfig of [{}, { includeThoughts: true }, { includeThoughts: false }, { thinkingBudget: 0 },
      { includeThoughts: false, thinkingBudget: 0 }, { includeThoughts: true, thinkingBudget: 0 },
      { thinkingLevel: 'THINKING_LEVEL_UNSPECIFIED' }, { includeThoughts: true, thinkingLevel: 'THINKING_LEVEL_UNSPECIFIED' }]) {
      const turn = decode({ generationConfig: { temperature: 1, topP: 0.95, topK: 64, thinkingConfig } })
      assert.deepEqual(turn.controls, { stream: false, temperature: 1, topP: 0.95, topK: 64 })
    }
    for (const thinkingConfig of [{ thinkingBudget: 1 }, { thinkingBudget: 512 }, { includeThoughts: true, thinkingBudget: 8192 },
      { thinkingBudget: -1 }, { includeThoughts: true, thinkingBudget: -1 },
      ...['MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH'].flatMap(thinkingLevel => [
        { thinkingLevel }, { includeThoughts: true, thinkingLevel }, { includeThoughts: false, thinkingLevel },
      ])]) {
      rejects(() => decode({ generationConfig: { thinkingConfig } }), 'UNSUPPORTED_THINKING')
    }
    for (const thinkingBudget of [-2, 1.5, '0', NaN, Number.MAX_SAFE_INTEGER + 1, null]) {
      rejects(() => decode({ generationConfig: { thinkingConfig: { thinkingBudget } } }), 'INVALID_THINKING_BUDGET')
    }
    for (const thinkingConfig of [null, [], 'high', { SENTINEL: true }, { includeThoughts: 'true' },
      { includeThoughts: 1 }, { includeThoughts: null }, { thinkingLevel: 'high' }, { thinkingLevel: 'MAX' },
      { thinkingLevel: '' }, { thinkingLevel: 1 }, { thinkingBudget: 0, thinkingLevel: 'THINKING_LEVEL_UNSPECIFIED' },
      { thinkingBudget: 0, thinkingLevel: 'HIGH' }, { thinkingBudget: 1024, thinkingLevel: 'LOW' }]) {
      rejects(() => decode({ generationConfig: { thinkingConfig } }), 'INVALID_THINKING')
    }
  })

  test('accepts synthetic thoughtSignature bypass only on model functionCall parts across two tool rounds', () => {
    for (const bypass of ['skip_thought_signature_validator', 'context_engineering_is_the_way_to_go']) {
      const turn = decode({ contents: [
        entry('user', text('check repo')),
        entry('model', { ...call('read_file', 'c1', { file_path: 'a.ts' }), thoughtSignature: bypass }, call('list_dir', 'c2', { dir_path: '.' })),
        entry('user', result('read_file', 'c1', { output: 'ok' }), result('list_dir', 'c2', { output: 'a.ts' })),
        entry('model', { ...call('read_file', 'c3', { file_path: 'b.ts' }), thoughtSignature: bypass }),
        entry('user', result('read_file', 'c3', { output: 'done' })),
      ] })
      assert.deepEqual(turn.messages.map(m => m.role), ['user', 'assistant', 'tool', 'assistant', 'tool'])
      assert.deepEqual(turn.messages[1].blocks.map(b => b.id), ['c1', 'c2'])
      assert.deepEqual(turn.messages[3].blocks, [{ kind: 'call', id: 'c3', name: 'read_file', value: { file_path: 'b.ts' } }])
      assert.deepEqual(turn.messages[4].blocks, [{ kind: 'result', id: 'c3', name: 'read_file', value: { output: 'done' } }])
      assert.doesNotMatch(JSON.stringify(turn), new RegExp(bypass))
    }
    const legacyTwoRound = decode({ contents: [
      entry('user', text('two rounds without ids')),
      entry('model', { ...call('read_file', undefined, { file_path: '1' }), thoughtSignature: 'skip_thought_signature_validator' }),
      entry('user', result('read_file', undefined, { output: 'r1' })),
      entry('model', { ...call('read_file', undefined, { file_path: '2' }), thoughtSignature: 'skip_thought_signature_validator' }),
      entry('user', result('read_file', undefined, { output: 'r2' })),
    ] })
    assert.deepEqual(legacyTwoRound.messages[2].blocks.map(b => b.id), ['gemini_1_0'])
    assert.deepEqual(legacyTwoRound.messages[4].blocks.map(b => b.id), ['gemini_3_0'])
    for (const part of [
      { ...call('f', 'c1'), thoughtSignature: 'CiQBAg==' },
      { ...call('f', 'c1'), thoughtSignature: '' },
      { ...call('f', 'c1'), thoughtSignature: null },
      { text: 'hi', thoughtSignature: 'skip_thought_signature_validator' },
      { thoughtSignature: 'skip_thought_signature_validator' },
      { functionCall: 'bad', thoughtSignature: 'skip_thought_signature_validator' },
    ]) {
      rejects(() => decode({ contents: [entry('model', part)] }), 'UNSUPPORTED_THOUGHT_SIGNATURE')
    }
    rejects(() => decode({ contents: [
      entry('model', call('f', 'c1')),
      entry('user', { ...result('f', 'c1'), thoughtSignature: 'skip_thought_signature_validator' }),
    ] }), 'UNSUPPORTED_THOUGHT_SIGNATURE')
    rejects(() => decode({ systemInstruction: entry('user', { text: 'sys', thoughtSignature: 'skip_thought_signature_validator' }) }),
      'UNSUPPORTED_THOUGHT_SIGNATURE')
    for (const extra of [{ text: '' }, { thought: true }]) {
      rejects(() => decode({ contents: [entry('model', { ...call('f', 'c1'), thoughtSignature: 'skip_thought_signature_validator', ...extra })] }),
        'INVALID_PART')
    }
  })

  test('flattens declarations and normalizes schema positions without rewriting literal objects or property names', () => {
    const literal = { type: 'STRING', properties: { type: 'OBJECT' } }
    const parameters = {
      type: 'OBJECT', required: ['type', 'STRING'], properties: {
        type: { type: 'STRING', enum: ['INTEGER', 'OBJECT'] },
        STRING: { type: 'ARRAY', items: { anyOf: [{ type: 'BOOLEAN' }, { type: 'NULL' }] } },
        enum: { type: 'OBJECT', default: literal, examples: [literal], additionalProperties: { type: 'NUMBER' } },
      },
    }
    const original = structuredClone(parameters)
    const more = { type: 'object', $defs: { data: { type: ['INTEGER', 'NULL'] } }, properties: { x: { $ref: '#/$defs/data' } } }
    const turn = decode({ tools: [
      { functionDeclarations: [{ name: 'one', description: '1', parameters }, { name: 'two', parametersJsonSchema: more }] },
      { functionDeclarations: [{ name: 'zero' }] },
    ] })
    assert.deepEqual(turn.tools, [
      { type: 'function', name: 'one', description: '1', parameters: {
        type: 'object', required: ['type', 'STRING'], properties: {
          type: { type: 'string', enum: ['INTEGER', 'OBJECT'] },
          STRING: { type: 'array', items: { anyOf: [{ type: 'boolean' }, { type: 'null' }] } },
          enum: { type: 'object', default: literal, examples: [literal], additionalProperties: { type: 'number' } },
        },
      } },
      { type: 'function', name: 'two', parameters: { ...more, $defs: { data: { type: ['integer', 'null'] } } } },
      { type: 'function', name: 'zero', parameters: {} },
    ])
    assert.deepEqual(parameters, original)
  })

  test('rejects conflicting or malformed schemas and duplicate declarations', () => {
    for (const bad of [null, [], { type: 'UNKNOWN' }, { properties: [] }, { type: 'STRING' },
      { items: null }, { anyOf: {} }, { $ref: 'https://example.invalid/SENTINEL' }]) {
      rejects(() => decode({ tools: [{ functionDeclarations: [{ name: 'f', parameters: bad }] }] }))
    }
    for (const bad of [null, {}, [null], [...tools, tools[0]], [{ functionDeclarations: [] }],
      [{ functionDeclarations: [{ name: 'f', parameters: {}, parametersJsonSchema: {} }] }],
      [{ functionDeclarations: [{ name: 'f', description: 0 }] }]]) {
      rejects(() => decode({ tools: bad }))
    }
  })

  test('maps sampling, single candidate, stop sequences, and text/JSON response formats', () => {
    const generationConfig = { maxOutputTokens: 100, temperature: 0, topP: 0, topK: 8, stopSequences: ['END'],
      candidateCount: 1, responseModalities: ['TEXT'], responseMimeType: 'text/plain' }
    assert.deepEqual(decode({ generationConfig }).controls, {
      stream: false, maxTokens: 100, temperature: 0, topP: 0, topK: 8, stopSequences: ['END'], responseFormat: { type: 'text' },
    })
    const json = { responseMimeType: 'application/json' }
    assert.deepEqual(decode({ generationConfig: json }).controls.responseFormat, { type: 'json_object' })
    for (const key of ['responseSchema', 'responseJsonSchema']) {
      const config = { ...json, [key]: { type: 'ARRAY', items: { type: 'STRING' } } }
      assert.deepEqual(decode({ generationConfig: config }).controls.responseFormat,
        { type: 'json_schema', schema: { type: 'array', items: { type: 'string' } } })
    }
  })

  test('rejects unsupported generation options and invalid parameter combinations', () => {
    for (const generationConfig of [null, [], { candidateCount: 2 }, { candidateCount: 0 }, { maxOutputTokens: 0 },
      { maxOutputTokens: Number.MAX_SAFE_INTEGER + 1 }, { temperature: -1 }, { temperature: '0' },
      { topP: 1.1 }, { topK: 0.5 }, { stopSequences: [''] }, { stopSequences: 'bad' },
      { responseMimeType: 'image/png' }, { responseSchema: {} }, { responseMimeType: 'text/plain', responseJsonSchema: {} },
      { responseMimeType: 'application/json', responseSchema: null },
      { responseMimeType: 'application/json', responseSchema: {}, responseJsonSchema: {} }]) {
      rejects(() => decode({ generationConfig }))
    }
  })

  test('maps AUTO/NONE/ANY, forces one name, and restricts several names to declared tools', () => {
    for (const [mode, choice] of [['AUTO', 'auto'], ['NONE', 'none'], ['ANY', 'required']]) {
      assert.equal(decode({ tools, toolConfig: toolConfig(mode) }).controls.toolChoice, choice)
    }
    const one = decode({ tools, toolConfig: toolConfig('ANY', ['c']) })
    assert.deepEqual(one.controls.toolChoice, { type: 'function', name: 'c' })
    const subset = decode({ tools, toolConfig: toolConfig('ANY', ['c', 'a']) })
    assert.equal(subset.controls.toolChoice, 'required')
    assert.deepEqual(subset.tools.map(t => t.name), ['a', 'c'])
    for (const config of [null, {}, toolConfig('BAD'), toolConfig('NONE', ['a']), toolConfig('AUTO', ['a']),
      toolConfig('ANY', ['SENTINEL']), toolConfig('ANY', []), toolConfig('ANY', ['a', 'a'])]) {
      rejects(() => decode({ tools, toolConfig: config }))
    }
    rejects(() => decode({ toolConfig: toolConfig('ANY') }), 'INVALID_TOOL_CHOICE')
  })

  test('counts the already unwrapped gateway request with its system prompt, declarations and tool history intact', () => {
    const normalized = { ...second.body, model, stream: false }
    const { messages, tools } = decodeGeminiRequest(normalized)
    assert.deepEqual(decodeGeminiCountInput(normalized), { messages, tools })
    assert.equal(messages[0].role, 'system')
    assert.equal(messages.at(-1).role, 'tool')
    assert.equal(tools.length, 1)
  })

  test('counts direct contents or one nested request with the exact path model, returning only messages and tools', () => {
    assert.deepEqual(decodeGeminiCountInput({ contents }, { model }), { messages: decode({}).messages, tools: [] })
    const turn = decodeGeminiRequest(second.body, { model })
    for (const nestedModel of [undefined, model, 'models/' + model]) {
      const generateContentRequest = { ...second.body, model: nestedModel }
      assert.deepEqual(decodeGeminiCountInput({ model, stream: false, generateContentRequest }), { messages: turn.messages, tools: turn.tools })
    }
    for (const bad of [{}, { contents, stream: true }, { contents, generateContentRequest: { contents } },
      { generateContentRequest: null }, { generateContentRequest: { contents, model: 'models/other' } },
      { generateContentRequest: { contents, session: 'SENTINEL' } }, { generateContentRequest: { contents, stream: true } },
      { contents: [entry('user', { fileData: {} })] }]) {
      rejects(() => decodeGeminiCountInput({ model, ...bad }))
    }
    const twoRoundContents = [
      entry('user', text('q')),
      entry('model', { ...call('read_file', 'c1', { file_path: 'a' }), thoughtSignature: 'skip_thought_signature_validator' }),
      entry('user', result('read_file', 'c1', { output: 'one' })),
      entry('model', { ...call('read_file', 'c2', { file_path: 'b' }), thoughtSignature: 'skip_thought_signature_validator' }),
      entry('user', result('read_file', 'c2', { output: 'two' })),
    ]
    const plainContents = twoRoundContents.map(c => ({ ...c, parts: c.parts.map(({ thoughtSignature: _, ...p }) => p) }))
    assert.deepEqual(
      decodeGeminiCountInput({ contents: twoRoundContents }, { model }),
      decodeGeminiCountInput({ contents: plainContents }, { model }),
    )
    const wrapped = {
      model: 'models/' + model,
      contents: twoRoundContents,
      systemInstruction: entry('user', text('Use tools.')),
      tools,
      generationConfig: { temperature: 1, topP: 0.95, topK: 64, thinkingConfig: { includeThoughts: true } },
    }
    assert.deepEqual(
      decodeGeminiCountInput({ model, generateContentRequest: wrapped }),
      decodeGeminiCountInput({ model, generateContentRequest: { ...wrapped, generationConfig: { temperature: 1, topP: 0.95, topK: 64 } } }),
    )
    for (const thinkingConfig of [{ includeThoughts: true, thinkingBudget: 8192 }, { thinkingBudget: -1 }, { thinkingLevel: 'HIGH' }]) {
      rejects(() => decodeGeminiCountInput({ model, generateContentRequest: { contents, generationConfig: { thinkingConfig } } }), 'UNSUPPORTED_THINKING')
    }
    rejects(() => decodeGeminiCountInput({ model, generateContentRequest: { contents, generationConfig: { thinkingConfig: { thinkingBudget: -2 } } } }), 'INVALID_THINKING_BUDGET')
    rejects(() => decodeGeminiCountInput({ model, contents: [entry('model', { ...call('f', 'c1'), thoughtSignature: 'SENTINEL' })] }), 'UNSUPPORTED_THOUGHT_SIGNATURE')
  })
}

const open = (index, kind, value, extra) => ({ kind: 'open', index, block: { kind, value, ...extra } })
const openCall = (index, id, value = {}) => open(index, 'call', value, { id, name: 'read' })
const delta = (index, field, data) => ({ kind: 'delta', index, field, data })
const close = index => ({ kind: 'close', index })
const finish = (reason = 'stop') => ({ kind: 'finish', reason })
const usage = usage => ({ kind: 'usage', usage })
const parse = (framing, wire) => {
  if (framing === 'json-array') return JSON.parse(wire)
  const parser = createSseParser(), frames = []
  for (const byte of new TextEncoder().encode(wire)) frames.push(...parser.push(Uint8Array.of(byte)))
  frames.push(...parser.flush())
  assert.equal(parser.hasPending, false)
  return frames.map(frame => {
    assert.equal(frame.event, undefined)
    assert.equal(frame.heartbeat, false)
    assert.notEqual(frame.data, '[DONE]')
    return JSON.parse(frame.data)
  })
}

function roundTrip(events, expectedChunks) {
  const response = aggregateGeminiResponse(events, { model })
  for (const framing of ['json', 'sse', 'json-array']) {
    const encoder = createGeminiStreamEncoder({ model, framing })
    const frames = events.flatMap(e => encoder.push(e))
    assert.equal(encoder.error, undefined)
    assert.equal(encoder.finished, true)
    assert.deepEqual(encoder.finalResponse, response)
    if (framing === 'json') {
      assert.equal(frames.length, 1)
      assert.deepEqual(JSON.parse(frames[0]), response)
      continue
    }
    const chunks = parse(framing, frames.join(''))
    if (expectedChunks) assert.deepEqual(chunks, expectedChunks)
    const terminal = chunks.pop(), parts = []
    for (const chunk of chunks) {
      const [{ content }] = chunk.candidates
      assert.deepEqual(chunk, { candidates: [{ index: 0, content: { role: 'model', parts: content.parts } }] })
      parts.push(...content.parts)
    }
    assert.deepEqual(terminal.candidates, [{ index: 0, finishReason: response.candidates[0].finishReason }])
    assert.deepEqual({ ...terminal, candidates: [{ ...terminal.candidates[0], content: { role: 'model', parts } }] }, response)
  }
  return response
}

export function registerEncode(test) {
  test('Gemini CLI fixture replays one completed call in a distinct second request, in all three framings', () => {
    assert.equal(path, '/v1beta/models/' + model + ':streamGenerateContent?alt=sse')
    assert.equal('model' in first.body || 'stream' in first.body, false)
    const turn = decodeGeminiRequest({ model, stream: true, ...first.body })
    assert.deepEqual(turn.messages.map(m => m.role), ['system', 'user'])
    assert.equal(turn.controls.toolChoice, 'auto')
    assert.deepEqual(turn.tools[0].parameters, { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] })
    const answer = roundTrip(first.events, first.chunks)
    assert.deepEqual(answer.candidates[0].content, second.body.contents[1])
    const replay = decodeGeminiRequest({ model, stream: true, ...second.body })
    assert.deepEqual(replay.messages.slice(-2), [
      { role: 'assistant', blocks: [{ kind: 'call', id: 'call_branch_1', name: 'read_branch', value: { path: '.' } }] },
      { role: 'tool', blocks: [{ kind: 'result', id: 'call_branch_1', name: 'read_branch', value: { output: 'main' } }] },
    ])
    assert.equal(roundTrip(second.events, second.chunks).candidates[0].finishReason, 'STOP')
  })

  test('buffers interleaved calls closing in reverse and later text until the earliest open call is complete', () => {
    const waiting = [
      openCall(9, 'a'), delta(9, 'args', '{"n":'), openCall(3, 'b', '{"m":'),
      delta(3, 'args', '2}'), close(3), open(7, 'text', 'after'), delta(7, 'text', '!'), close(7), delta(9, 'args', '1}'),
    ]
    const encoder = createGeminiStreamEncoder({ framing: 'json-array' })
    for (const event of waiting) assert.deepEqual(encoder.push(event), [])
    const released = encoder.push(close(9))
    assert.equal(released.length, 4)
    assert.match(released[0], /^\[\{/)
    assert.ok(released.slice(1).every(f => f.startsWith(',{')))
    const end = encoder.push(finish('tool'))
    assert.equal(end.length, 1)
    assert.ok(end[0].endsWith(']'))
    const chunks = JSON.parse([...released, ...end].join(''))
    const response = roundTrip([...waiting, close(9), finish('tool')], chunks)
    assert.deepEqual(response.candidates[0].content.parts, [
      call('read', 'a', { n: 1 }), call('read', 'b', { m: 2 }), text('after'), text('!'),
    ])
  })

  test('streams initial text and individual deltas while holding a later ready call behind an open text block', () => {
    const events = [open(5, 'text', 'A'), openCall(0, 'zero'), close(0), delta(5, 'text', '中'), close(5), finish()]
    const encoder = createGeminiStreamEncoder({ framing: 'sse' })
    const writes = events.map(e => encoder.push(e))
    assert.deepEqual(writes.map(chunks => chunks.length), [1, 0, 0, 1, 1, 1])
    assert.deepEqual(roundTrip(events).candidates[0].content.parts, [text('A'), text('中'), call('read', 'zero', {})])
  })

  test('closes zero-argument and prefilled calls implicitly, with no partial arguments or duplicate calls', () => {
    const response = roundTrip([openCall(2, 'a'), openCall(0, 'b', { nested: [true, null] }), finish('tool')])
    assert.deepEqual(response.candidates[0].content.parts, [call('read', 'a', {}), call('read', 'b', { nested: [true, null] })])
  })

  test('maps all finish reasons and emits just the terminal candidate when there is no visible content', () => {
    for (const [reason, finishReason] of Object.entries({
      stop: 'STOP', tool: 'STOP', length: 'MAX_TOKENS', filter: 'SAFETY', refusal: 'OTHER', pause: 'OTHER',
    })) {
      const response = roundTrip([finish(reason)], [{ candidates: [{ index: 0, finishReason }] }])
      assert.deepEqual(response, { candidates: [{ index: 0, finishReason, content: { role: 'model', parts: [] } }] })
    }
  })

  test('never emits hidden thinking or signatures, and defers the JSON-array prefix until a visible chunk', () => {
    const hidden = [
      { kind: 'start', id: 'SENTINEL' }, usage({ input: 0 }), open(0, 'reasoning', 'SENTINEL'),
      delta(0, 'thinking', 'SENTINEL'), delta(0, 'signature', 'SENTINEL'), open(1, 'text', ''), delta(1, 'text', ''),
    ]
    const encoder = createGeminiStreamEncoder({ framing: 'json-array' })
    for (const e of hidden) assert.deepEqual(encoder.push(e), [])
    const visible = delta(1, 'text', 'visible')
    assert.ok(encoder.push(visible)[0].startsWith('[{'))
    const response = roundTrip([...hidden, visible, finish()])
    assert.deepEqual(response.candidates[0].content.parts, [text('visible')])
    assert.doesNotMatch(JSON.stringify(response), /SENTINEL/)
  })

  test('merges cumulative usage across events and counts inclusive output, both cache writes and reads', () => {
    const response = roundTrip([
      usage({ input: 3, output: 1 }), usage({ reasoning: 2, cacheRead: 4 }), usage({ cacheWrite: 2, input: 10 }),
      usage({ output: 7 }), finish(),
    ])
    assert.deepEqual(response.usageMetadata, {
      promptTokenCount: 16, cachedContentTokenCount: 4, candidatesTokenCount: 5, thoughtsTokenCount: 2, totalTokenCount: 23,
    })
  })

  test('preserves zero usage and omits unknown totals and unavailable split counts', () => {
    for (const [counters, expected] of [
      [{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        { promptTokenCount: 0, totalTokenCount: 0, cachedContentTokenCount: 0, thoughtsTokenCount: 0, candidatesTokenCount: 0 }],
      [{ cacheRead: 4, output: 2 }, { cachedContentTokenCount: 4, candidatesTokenCount: 2 }],
      [{ cacheWrite: 2 }, undefined],
      [{ input: 5, reasoning: 0 }, { promptTokenCount: 5, thoughtsTokenCount: 0 }],
      [{ output: 5, reasoning: 5 }, { candidatesTokenCount: 0, thoughtsTokenCount: 5 }],
    ]) assert.deepEqual(roundTrip([usage(counters), finish()]).usageMetadata, expected)
  })

  test('rejects negative totals and reasoning over output at finish, even before implicit call closes', () => {
    for (const counters of [{ output: 1, reasoning: 2 }, { cacheWrite: -1 }, { input: -3 }, { output: -1 }, { reasoning: -1 }]) {
      const events = [openCall(0, 'pending'), usage(counters), finish()]
      const encoder = createGeminiStreamEncoder({ framing: 'json-array' })
      assert.deepEqual(events.flatMap(e => encoder.push(e)), [])
      assert.equal(encoder.error.code, 'INVALID_USAGE')
      assert.throws(() => aggregateGeminiResponse(events), { code: 'INVALID_USAGE', status: 502 })
    }
  })

  test('invalid first call or malformed implicit close stays precommit with no prefix, candidate or success finish', () => {
    for (const framing of ['json', 'json-array', 'sse']) {
      for (const events of [
        [openCall(0, 'bad', '{"x":'), close(0)], [openCall(0, 'bad', '[]'), finish()],
        [openCall(0, 'valid'), openCall(1, 'bad', 'null'), finish()],
      ]) {
        const encoder = createGeminiStreamEncoder({ framing })
        assert.deepEqual(events.flatMap(e => encoder.push(e)), [])
        assert.equal(encoder.finished, true)
        assert.equal(encoder.error.code, 'INVALID_TOOL_ARGUMENTS')
        assert.equal(encoder.finalResponse, null)
        assert.deepEqual(encoder.push(finish()), [])
        assert.throws(() => aggregateGeminiResponse(events), { code: 'INVALID_TOOL_ARGUMENTS', status: 502 })
      }
    }
  })

  test('after commit, malformed arguments, bad usage and upstream errors close the active framing with one static Google error', () => {
    for (const framing of ['json-array', 'sse']) {
      for (const bad of [
        [openCall(1, 'bad', 'SENTINEL'), close(1)],
        [usage({ output: 0, reasoning: 1 }), finish()],
        [{ kind: 'error', code: 'SENTINEL', status: 429 }],
      ]) {
        const encoder = createGeminiStreamEncoder({ framing })
        const frames = [open(0, 'text', 'ok'), close(0), ...bad].flatMap(event => encoder.push(event))
        assert.equal(encoder.finished, true)
        assert.ok(encoder.error instanceof GeminiCodecError)
        assert.doesNotMatch(encoder.error.message, /SENTINEL/)
        assert.equal(encoder.finalResponse, null)
        assert.deepEqual(encoder.push(finish()), [])
        assert.deepEqual(encoder.push({ kind: 'error', code: 'late' }), [])
        const wire = frames.join('')
        assert.doesNotMatch(wire, /SENTINEL|finishReason|\[DONE\]/)
        assert.deepEqual(parse(framing, wire), [
          { candidates: [{ index: 0, content: { role: 'model', parts: [text('ok')] } }] },
          { error: { code: 502, status: 'INTERNAL', message: 'Upstream error' } },
        ])
      }
    }
  })

  test('preserves shared stream validation, incomplete aggregate failure and terminal state', () => {
    rejects(() => createGeminiStreamEncoder({ framing: 'invalid' }), 'INVALID_FRAMING')
    assert.throws(() => aggregateGeminiResponse([open(0, 'text', 'x')]), { code: 'PREMATURE_EOF', status: 502 })
    assert.throws(() => aggregateGeminiResponse([close(42)]), { code: 'UNKNOWN_BLOCK' })
    assert.throws(() => aggregateGeminiResponse([openCall(0, 'a'), delta(0, 'text', 'bad')]), { code: 'INVALID_DELTA' })
    const encoder = createGeminiStreamEncoder({ framing: 'json' })
    assert.deepEqual(encoder.push(open(0, 'text', 'ready')), [])
    assert.equal(encoder.finalResponse, null)
    assert.equal(encoder.push(finish()).length, 1)
    assert.throws(() => encoder.push(finish()), { code: 'DUPLICATE_FINISH' })
  })
}
