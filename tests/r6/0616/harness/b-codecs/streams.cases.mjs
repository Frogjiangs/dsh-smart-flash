import assert from 'node:assert/strict'
import { createSseParser } from '../../../../../subscription/harness/sse.mjs'
import { aggregateChatCompletion, createChatStreamEncoder, decodeChatRequest } from '../../../../../subscription/harness/openai-chat.mjs'
import { aggregateResponsesResponse, createResponsesStreamEncoder } from '../../../../../subscription/harness/openai-responses.mjs'
import { aggregateMessagesResponse, createMessagesStreamEncoder } from '../../../../../subscription/harness/anthropic-messages.mjs'
import { createTextEncoder } from '../../../../../subscription/harness/text-codecs.mjs'
import { checkModelControls } from '../../../../../subscription/harness/model-controls.mjs'

const options = { model: 'm', created: 10, createdAt: 10, includeUsage: true }
const start = { kind: 'start', id: 'id' }
const open = (index, kind, value, more) => ({ kind: 'open', index, block: { kind, value, ...more } })
const delta = (index, field, data) => ({ kind: 'delta', index, field, data })
const close = index => ({ kind: 'close', index })
const usage = usage => ({ kind: 'usage', usage })
const finish = { kind: 'finish', reason: 'stop' }
const parallel = [
  open(9, 'call', '{"a":', { id: 'one', name: 'read', replayRef: 'fc_one' }),
  open(2, 'call', {}, { id: 'two', name: 'read', replayRef: 'fc_two' }),
  delta(2, 'args', '{"a":2}'), close(2), delta(9, 'args', '1}'), close(9),
  usage({ input: 0, cacheRead: 3 }), usage({ output: 0 }), { kind: 'finish', reason: 'tool' },
]
const stream = (encoder, events) => {
  const parser = createSseParser()
  const data = events.flatMap(e => encoder.push(e)).join('')
  const frames = [...parser.push(data), ...parser.flush()]
  assert.ok(encoder.finished)
  assert.equal(encoder.error, undefined)
  return frames.map(f => f.data === '[DONE]' ? f.data : JSON.parse(f.data))
}

function reconstructChat(frames) {
  const message = { content: '' }
  let finish_reason, usage
  assert.equal(frames.at(-1), '[DONE]')
  assert.equal(frames.filter(f => f === '[DONE]').length, 1)
  for (const frame of frames.slice(0, -1)) {
    if (!frame.choices.length) {
      assert.ok(finish_reason)
      assert.equal(usage, undefined)
      usage = frame.usage
      continue
    }
    assert.equal(usage, undefined)
    const choice = frame.choices[0]
    for (const [key, part] of Object.entries(choice.delta)) {
      if (key !== 'tool_calls') message[key] = (message[key] ?? '') + part
      else for (const item of part) {
        message.tool_calls ??= []
        const tool = message.tool_calls[item.index] ??= {
          id: item.id, type: item.type, function: { name: item.function.name, arguments: '' },
        }
        tool.function.arguments += item.function.arguments
      }
    }
    finish_reason = choice.finish_reason
  }
  if (!message.content && message.tool_calls) message.content = null
  const { id, created, model } = frames[0]
  return { id, object: 'chat.completion', created, model, choices: [{ index: 0, message, finish_reason }], ...(usage && { usage }) }
}

function reconstructResponses(frames) {
  const output = []
  for (const f of frames) {
    const item = output[f.output_index]
    switch (f.type) {
      case 'response.output_item.added': output[f.output_index] = f.item; break
      case 'response.content_part.added': item.content[f.content_index] = f.part; break
      case 'response.output_text.delta': item.content[f.content_index].text += f.delta; break
      case 'response.function_call_arguments.delta': item.arguments += f.delta; break
      case 'response.reasoning_summary_part.added': item.summary[f.summary_index] = f.part; break
      case 'response.reasoning_summary_text.delta': item.summary[f.summary_index].text += f.delta; break
      case 'response.output_item.done':
        item.status = 'completed'
        assert.deepEqual(item, f.item)
        break
    }
  }
  return output
}

function reconstructMessages(frames) {
  const message = frames[0].message
  let args = ''
  for (const { type, content_block, index, delta, usage } of frames) {
    if (type === 'content_block_start') {
      assert.equal(message.content.length, index)
      message.content.push(content_block)
      args = ''
    }
    const block = message.content[index]
    if (type === 'content_block_delta') {
      if (delta.type === 'input_json_delta') args += delta.partial_json
      else {
        const key = delta.type.replace('_delta', '')
        block[key] = (block[key] ?? '') + delta[key]
      }
    }
    if (type === 'content_block_stop' && args) block.input = JSON.parse(args)
    if (type === 'message_delta') {
      Object.assign(message, delta)
      Object.assign(message.usage, usage)
    }
  }
  return message
}

export function registerStreams(test) {
  for (const [name, create] of [['full', createChatStreamEncoder], ['text', opts => createTextEncoder('chat', opts)]]) {
    test(name + ' Chat emits null usage through finish, then known usage and exactly one DONE', () => {
      for (const counters of [[], [usage({ cacheRead: 0 })], [usage({ input: 0 }), usage({ output: 0 })]]) {
        const events = [start, open(0, 'text', 'a'), delta(0, 'text', 'b'), ...counters, finish]
        const encoder = create(options), frames = stream(encoder, events)
        const aggregate = aggregateChatCompletion(events, options)
        assert.deepEqual(encoder.finalResponse, aggregate)
        assert.deepEqual(reconstructChat(frames), aggregate)
        for (const f of frames.slice(0, -1)) if (f.choices.length) assert.equal(f.usage, null)
        assert.equal(frames.filter(f => f.choices?.length === 0).length, Number(counters.length > 0))
        if (counters.length === 1) assert.ok(!('total_tokens' in aggregate.usage))
        if (counters.length === 2) assert.equal(aggregate.usage.total_tokens, 0)
        const off = create({ ...options, includeUsage: false })
        assert.ok(stream(off, events).slice(0, -1).every(f => !('usage' in f)))
        assert.deepEqual(off.finalResponse, aggregate)
      }
    })

    test(name + ' Chat uses one trusted field and suppresses signed, redacted and encrypted replay', () => {
      const turn = decodeChatRequest({ model: 'reasoning', messages: [{ role: 'assistant', content: 'ok', reasoning: 'history' }] })
      const events = [start, open(0, 'reasoning', 'first '), delta(0, 'thinking', 'second'), close(0),
        open(1, 'reasoning', { thinking: 'secret', signature: 'secret' }), delta(1, 'thinking', 'secret'), close(1),
        open(2, 'reasoning', { encrypted_content: 'secret', summary: [] }), delta(2, 'thinking', 'secret'), close(2),
        open(3, 'reasoning', { type: 'redacted_thinking', data: 'secret' }), delta(3, 'thinking', 'secret'), close(3),
        open(4, 'reasoning', 'secret'), delta(4, 'thinking', 'secret'), delta(4, 'signature', 'secret'), close(4),
        open(5, 'reasoning', 'secret', { replayRef: 'secret' }), close(5), open(6, 'text', 'answer'), finish]
      assert.deepEqual(checkModelControls(turn, { id: 'm', policy: { messages: { reasoningField: 'reasoning' } } }), { turn })
      for (const field of [undefined, 'reasoning', 'reasoning_content']) {
        const policy = { chat: { reasoningField: field } }
        const { reasoningField } = checkModelControls(turn, { id: 'm', policy })
        const opts = { ...options, reasoningField }
        const frames = stream(create(opts), events), aggregate = aggregateChatCompletion(events, opts)
        assert.deepEqual(reconstructChat(frames), aggregate)
        assert.doesNotMatch(JSON.stringify(frames), /secret|history/)
        const message = { role: 'assistant', content: 'answer', ...(field && { [field]: 'first second' }) }
        assert.deepEqual(aggregate.choices[0].message, message)
        if (field) assert.deepEqual(frames.flatMap(f => f.choices?.[0]?.delta[field] ?? []), ['first ', 'second'])
      }
      const legacy = create({ ...options, includeReasoningField: true })
      assert.equal(reconstructChat(stream(legacy, events)).choices[0].message.reasoning_content, 'first second')
      const both = create({ ...options, includeReasoningField: true, reasoningField: 'reasoning' })
      assert.equal(reconstructChat(stream(both, events)).choices[0].message.reasoning, 'first second')
    })
  }

  test('text Chat accepts a legacy delta without an open and retains the text-only tool boundary', () => {
    const encoder = createTextEncoder('chat', options)
    const frames = stream(encoder, [delta(0, 'text', 'legacy'), finish])
    assert.deepEqual(reconstructChat(frames), encoder.finalResponse)
    assert.equal(encoder.finalResponse.choices[0].message.content, 'legacy')
    assert.throws(() => createTextEncoder('chat', options).push(parallel[0]), /Text only/)
  })

  test('Chat unsigned reasoning retains event order across overlapping and implicitly closed blocks', () => {
    const opts = { ...options, reasoningField: 'reasoning' }
    const events = [start, open(9, 'reasoning', 'a'), open(2, 'reasoning', 'b'), close(2),
      open(5, 'reasoning', 'secret', { signature: 'hidden' }), delta(9, 'thinking', 'c'), finish]
    const frames = stream(createChatStreamEncoder(opts), events)
    assert.doesNotMatch(JSON.stringify(frames), /secret|hidden/)
    assert.equal(reconstructChat(frames).choices[0].message.reasoning, 'abc')
    assert.deepEqual(reconstructChat(frames), aggregateChatCompletion(events, opts))
  })

  test('Chat reconstructs indexed, concurrent same-name calls even when they finish in reverse', () => {
    const events = [start, ...parallel]
    const json = aggregateChatCompletion(events, options)
    assert.deepEqual(reconstructChat(stream(createChatStreamEncoder(options), events)), json)
    assert.deepEqual(json.choices[0].message.tool_calls.map(t => [t.id, t.function.arguments]), [['one', '{"a":1}'], ['two', '{"a":2}']])
  })

  test('Responses reconstructs ordered item IDs, multiple summary parts and independent call IDs', () => {
    const events = [start, open(0, 'reasoning', { summary: [{ type: 'summary_text', text: 'initial' }], encrypted_content: 'opaque' }, { id: 'rs' }),
      delta(0, 'thinking', 'public'), close(0), open(1, 'reasoning', ''), delta(1, 'thinking', 'secret'), close(1),
      open(4, 'text', 'a'), delta(4, 'text', 'b'), close(4), ...parallel]
    const frames = stream(createResponsesStreamEncoder(options), events)
    const json = aggregateResponsesResponse(events, options)
    assert.deepEqual(frames.map(f => f.sequence_number), frames.map((_, i) => i))
    assert.doesNotMatch(JSON.stringify(frames), /secret|\[DONE\]/)
    assert.deepEqual(reconstructResponses(frames), json.output)
    assert.deepEqual(frames.at(-1).response, json)
    assert.deepEqual(json.output[0].summary.map(p => p.text), ['initial', 'public'])
    assert.deepEqual(json.output.slice(-2).map(t => [t.id, t.call_id]), [['fc_one', 'one'], ['fc_two', 'two']])
  })

  test('Messages reconstructed native blocks retain signatures, redaction and the source-open tool order', () => {
    const events = [start, open(0, 'reasoning', { type: 'thinking', thinking: 'a', signature: 's' }),
      delta(0, 'thinking', 'b'), delta(0, 'signature', 'ig'), close(0),
      open(1, 'reasoning', { type: 'redacted_thinking', data: 'opaque' }), close(1), ...parallel]
    const frames = stream(createMessagesStreamEncoder(options), events)
    const json = aggregateMessagesResponse(events, options)
    assert.equal(frames.at(-1).type, 'message_stop')
    assert.deepEqual(reconstructMessages(frames), json)
    assert.deepEqual(json.content[0], { type: 'thinking', thinking: 'ab', signature: 'sig' })
    assert.deepEqual(json.content.slice(-2).map(t => [t.id, t.input]), [['one', { a: 1 }], ['two', { a: 2 }]])
  })

  test('Messages always emits numeric start input_tokens, delta output_tokens and final usage across usage orderings', () => {
    const noUsageEvents = [start, open(0, 'text', 'a'), finish]
    const noUsageEnc = createMessagesStreamEncoder(options)
    const noUsageFrames = stream(noUsageEnc, noUsageEvents)
    assert.doesNotMatch(JSON.stringify(noUsageFrames), /\[DONE\]/)
    assert.deepEqual(noUsageFrames[0].message.usage, { input_tokens: 0 })
    assert.deepEqual(noUsageFrames.at(-2).usage, { output_tokens: 0 })
    assert.deepEqual(noUsageEnc.finalResponse.usage, { input_tokens: 0, output_tokens: 0 })
    assert.deepEqual(reconstructMessages(noUsageFrames), aggregateMessagesResponse(noUsageEvents, options))

    const lateUsageEvents = [start, open(0, 'text', 'hi'), close(0), usage({ input: 24, cacheRead: 6, output: 9 }), finish]
    const lateEnc = createMessagesStreamEncoder(options)
    const lateFrames = stream(lateEnc, lateUsageEvents)
    assert.deepEqual(lateFrames[0].message.usage, { input_tokens: 0 })
    assert.deepEqual(lateFrames.at(-2).usage, { input_tokens: 24, cache_read_input_tokens: 6, output_tokens: 9 })
    assert.deepEqual(lateEnc.finalResponse.usage, { input_tokens: 24, cache_read_input_tokens: 6, output_tokens: 9 })
    assert.deepEqual(reconstructMessages(lateFrames), aggregateMessagesResponse(lateUsageEvents, options))

    const lateToolEvents = [
      start, open(0, 'call', '', { id: 'c1', name: 'read' }), delta(0, 'args', '{"path":"a"}'), close(0),
      usage({ input: 24, output: 9 }), { kind: 'finish', reason: 'tool' },
    ]
    const lateToolEnc = createMessagesStreamEncoder(options)
    const lateToolFrames = stream(lateToolEnc, lateToolEvents)
    assert.deepEqual(lateToolFrames[0].message.usage, { input_tokens: 0 })
    assert.deepEqual(lateToolFrames.at(-2).usage, { input_tokens: 24, output_tokens: 9 })
    assert.deepEqual(lateToolEnc.finalResponse.usage, { input_tokens: 24, output_tokens: 9 })
    assert.deepEqual(reconstructMessages(lateToolFrames), aggregateMessagesResponse(lateToolEvents, options))

    const inputOnlyEvents = [start, usage({ input: 8, cacheRead: 2 }), open(0, 'text', 'main'), close(0), finish]
    const inputOnlyEnc = createMessagesStreamEncoder(options)
    const inputOnlyFrames = stream(inputOnlyEnc, inputOnlyEvents)
    assert.deepEqual(inputOnlyFrames[0].message.usage, { input_tokens: 8, cache_read_input_tokens: 2 })
    assert.deepEqual(inputOnlyFrames.at(-2).usage, { input_tokens: 8, cache_read_input_tokens: 2, output_tokens: 0 })
    assert.deepEqual(inputOnlyEnc.finalResponse.usage, { input_tokens: 8, cache_read_input_tokens: 2, output_tokens: 0 })
    assert.deepEqual(reconstructMessages(inputOnlyFrames), aggregateMessagesResponse(inputOnlyEvents, options))
  })

  test('no other wire synthesizes missing counters or emits a Chat sentinel', () => {
    for (const create of [createResponsesStreamEncoder,
      o => createTextEncoder('messages', o), o => createTextEncoder('responses', o)]) {
      const encoder = create(options)
      const frames = stream(encoder, [start, open(0, 'text', 'a'), finish])
      assert.doesNotMatch(JSON.stringify(frames), /\[DONE\]|input_tokens|output_tokens/)
      assert.doesNotMatch(JSON.stringify(encoder.finalResponse), /input_tokens|output_tokens/)
    }
  })
}
