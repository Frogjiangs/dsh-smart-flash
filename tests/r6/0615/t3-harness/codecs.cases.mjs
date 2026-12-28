import assert from 'node:assert/strict'
import { createSseParser, formatSseEvent, formatSseComment, SseError } from '../../../../subscription/harness/sse.mjs'
import { createPrecommitBuffer, PrecommitBufferError } from '../../../../subscription/harness/precommit-buffer.mjs'
import { decodeChatRequest, createChatStreamEncoder, aggregateChatCompletion, ChatCodecError } from '../../../../subscription/harness/openai-chat.mjs'
import { decodeResponsesRequest, createResponsesStreamEncoder, aggregateResponsesResponse, ResponsesCodecError } from '../../../../subscription/harness/openai-responses.mjs'
import { decodeMessagesRequest, createMessagesStreamEncoder, aggregateMessagesResponse, MessagesCodecError } from '../../../../subscription/harness/anthropic-messages.mjs'

export function registerCodecs(describe, it) {
  const parseFrames = chunks => {
    const p = createSseParser(), out = []
    for (const c of chunks) out.push(...p.push(c))
    return [...out, ...p.flush()]
  }
  const open = (index, block) => ({ kind: 'open', index, block })
  const delta = (index, field, data) => ({ kind: 'delta', index, field, data })
  const close = index => ({ kind: 'close', index })

  describe('sse.mjs', () => {
    it('parses byte-split UTF-8, split CRLF/LF/CR, BOM, packed frames, and multi-line data', () => {
      const raw = '\uFEFFevent: msg\r\nid: 7\r\nretry: 1500\r\ndata: 你好\r\ndata: 世界🚀\r\n\r\ndata: lineA\rdata: lineB\r\r'
      const bytes = new TextEncoder().encode(raw), parser = createSseParser(), frames = []
      for (let i = 0; i < bytes.length; i++) frames.push(...parser.push(bytes.subarray(i, i + 1)))
      frames.push(...parser.flush())
      assert.deepEqual(frames, [
        { heartbeat: false, event: 'msg', data: '你好\n世界🚀', id: '7', retry: 1500 },
        { heartbeat: false, event: undefined, data: 'lineA\nlineB', id: undefined, retry: undefined },
      ])
      assert.equal(parser.hasPending, false)
    })
    it('tags comment/heartbeat lines so callers never reset first-token watchdogs', () => {
      const frames = parseFrames([`${formatSseComment('keep-alive')}: ping\n${formatSseEvent('chunk', { ok: true })}`])
      let watchdogResets = 0
      for (const f of frames) if (!f.heartbeat) watchdogResets++
      assert.deepEqual(frames.slice(0, 2), [{ heartbeat: true, comment: 'keep-alive' }, { heartbeat: true, comment: 'ping' }])
      assert.equal(frames[2].heartbeat, false)
      assert.equal(watchdogResets, 1)
    })
    it('enforces maxFrameBytes/maxBufferBytes (SSE_FRAME_TOO_LARGE) and multi-line formatSseEvent', () => {
      assert.throws(() => createSseParser({ maxFrameBytes: 32 }).push(`data: ${'x'.repeat(40)}\n\n`), e => e instanceof SseError && e.code === 'SSE_FRAME_TOO_LARGE')
      assert.throws(() => createSseParser({ maxFrameBytes: 128, maxBufferBytes: 24 }).push(`data: ${'y'.repeat(30)}`), e => e instanceof SseError && e.code === 'SSE_FRAME_TOO_LARGE')
      assert.throws(() => formatSseEvent('bad\nevent', 'x'), e => e instanceof SseError && e.code === 'SSE_INVALID_HEADER')
      assert.deepEqual(parseFrames([formatSseEvent('chunk', 'a\nb', { id: '42', retry: 500 })]), [{ heartbeat: false, event: 'chunk', data: 'a\nb', id: '42', retry: 500 }])
    })
  })

  describe('precommit-buffer.mjs', () => {
    it('buffers pre-output shells and performs zero-leak silent failover rollback', () => {
      let abortedReason
      const buf = createPrecommitBuffer({ onAbort: r => { abortedReason = r } })
      const pre = [buf.push({ kind: 'start', id: 'cand_bad_id' }), buf.push(open(0, { kind: 'text', value: '' })), buf.push(delta(0, 'text', '')), buf.push({ kind: 'usage', usage: { input: 0, output: 0 } })]
      assert.equal(pre.some(x => x.committed || x.events.length > 0), false)
      assert.equal(buf.bufferedCount, 4)
      const errRes = buf.push({ kind: 'error', code: 'RATE_LIMITED', status: 429 })
      assert.equal(errRes.committed, false)
      assert.equal(errRes.canFailover, true)
      assert.deepEqual(errRes.events, [])
      const disc = buf.abortAndDiscard('failover_429')
      assert.equal(abortedReason, 'failover_429')
      assert.equal(disc.discardedCount, 4)
      assert.equal(disc.committed, false)
      assert.equal(buf.push(delta(0, 'text', 'late')).dropped, true)
    })

    it('commits on first substantive text/thinking/signature/refusal/call/args and flushes in exact order', () => {
      const triggers = [delta(0, 'text', 'Hi'), delta(0, 'thinking', 'hmm'), delta(0, 'signature', 'sig_1'), delta(0, 'args', '{}'), open(0, { kind: 'refusal', value: 'no' }), open(0, { kind: 'call', id: 'c1', name: 'fn', value: '' }), { kind: 'finish', reason: 'stop' }]
      for (const t of triggers) {
        const buf = createPrecommitBuffer()
        buf.push({ kind: 'start', id: 'cand_ok' })
        buf.push(open(0, { kind: 'text', value: '' }))
        const res = buf.push(t)
        assert.equal(res.committed && res.justCommitted, true)
        assert.deepEqual(res.events.map(e => e.kind), ['start', 'open', t.kind])
        assert.equal(buf.canSilentFailover({ code: 'STREAM_CLOSED' }), false)
      }
    })

    it('tracks billedUsage independently to block post-billed disconnect retries and enforces caps', () => {
      const buf = createPrecommitBuffer()
      buf.push({ kind: 'start', id: 'cand_billed' })
      const u = buf.push({ kind: 'usage', usage: { input: 120 } })
      assert.equal(u.committed, false)
      assert.equal(u.billedUsage, true)
      assert.equal(buf.canSilentFailover(), false)
      assert.equal(buf.push({ kind: 'error', code: 'STREAM_CLOSED' }).canFailover, false)
      const b1 = createPrecommitBuffer({ maxEvents: 1 })
      b1.push({ kind: 'start', id: 'a' })
      assert.throws(() => b1.push(open(0, { kind: 'text', value: '' })), e => e instanceof PrecommitBufferError && e.code === 'PRECOMMIT_BUFFER_OVERFLOW')
      assert.throws(() => createPrecommitBuffer({ maxBytes: 16 }).push({ kind: 'start', id: 'very_long_candidate_id' }), e => e instanceof PrecommitBufferError && e.code === 'PRECOMMIT_BUFFER_OVERFLOW')
    })
  })

  describe('openai-chat.mjs', () => {
    it('decodes requests and round-trips streaming SSE + non-streaming JSON from the exact same events', () => {
      const turn = decodeChatRequest({
        model: 'flash-1214', n: 1, stream: true, stream_options: { include_usage: true },
        messages: [
          { role: 'system', content: 'Be terse.' },
          { role: 'developer', content: 'Follow schema.' },
          { role: 'user', content: 'Weather?' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'weather', arguments: '{"city":"NYC"}' } }] },
          { role: 'tool', tool_call_id: 'tc_1', name: 'weather', content: '{"temp":22}' },
        ],
        tools: [{ type: 'function', function: { name: 'weather', parameters: { type: 'object' }, strict: true } }],
      })
      assert.deepEqual(turn.messages.map(m => m.role), ['system', 'developer', 'user', 'assistant', 'tool'])
      assert.equal(turn.messages[4].blocks[0].id, 'tc_1')
      assert.equal(turn.tools[0].name, 'weather')
      const events = [
        { kind: 'start', id: 'chatcmpl_9' },
        open(0, { kind: 'reasoning', value: '' }), delta(0, 'thinking', 'hidden reasoning'), close(0),
        open(1, { kind: 'text', value: '' }), delta(1, 'text', 'Checking '), close(1),
        open(2, { kind: 'call', id: 'call_1', name: 'weather', value: '' }),
        delta(2, 'args', '{"city":'), delta(2, 'args', '"NYC"}'), close(2),
        { kind: 'usage', usage: { input: 40, cacheRead: 60, output: 15, reasoning: 5 } },
        { kind: 'finish', reason: 'tool' },
      ]
      const enc = createChatStreamEncoder({ model: 'flash-1214', created: 100, includeUsage: true })
      const frames = parseFrames(events.flatMap(e => enc.push(e)))
      assert.equal(frames.at(-1).data, '[DONE]')
      const chunks = frames.slice(0, -1).map(f => JSON.parse(f.data))
      assert.equal(chunks[0].choices[0].delta.role, 'assistant')
      assert.equal(chunks.some(c => JSON.stringify(c).includes('hidden reasoning')), false)
      assert.equal(chunks.at(-1).usage.prompt_tokens, 100)
      assert.equal(chunks.at(-1).usage.prompt_tokens_details.cached_tokens, 60)
      const json = aggregateChatCompletion(events, { model: 'flash-1214', created: 100 })
      assert.equal(json.choices[0].message.content, 'Checking ')
      assert.equal(json.choices[0].message.tool_calls[0].function.arguments, '{"city":"NYC"}')
      assert.equal(json.choices[0].finish_reason, 'tool_calls')
    })

    it('rejects n > 1 / malformed 4xx inputs, malformed tool JSON, and emits post-commit error frames', () => {
      for (const bad of [
        { model: 'm', n: 2, messages: [{ role: 'user', content: 'hi' }] },
        { model: 'm', store: true, messages: [{ role: 'user', content: 'hi' }] },
        { model: 'm', logprobs: true, messages: [{ role: 'user', content: 'hi' }] },
        { model: 'm', messages: [{ role: 'tool', content: 'no id' }] },
        { model: 'm', messages: [] },
      ]) assert.throws(() => decodeChatRequest(bad), e => e instanceof ChatCodecError && e.status === 400)
      const enc = createChatStreamEncoder({ model: 'flash-1214' })
      enc.push({ kind: 'start', id: 'c_err' })
      const errFrames = parseFrames(enc.push({ kind: 'error', code: 'UPSTREAM_RESET' }))
      assert.equal(JSON.parse(errFrames[0].data).error.code, 'UPSTREAM_RESET')
      assert.equal(errFrames.some(f => f.data === '[DONE]'), false)
      assert.throws(() => aggregateChatCompletion([open(0, { kind: 'call', id: 'c1', name: 'f', value: '{"cut":' }), { kind: 'finish', reason: 'tool' }], { model: 'flash-1214' }), e => e instanceof ChatCodecError && e.code === 'INVALID_TOOL_ARGUMENTS')
    })
  })

  describe('openai-responses.mjs', () => {
    it('decodes /v1/responses and encodes monotonic SSE without [DONE], preserving summary only', () => {
      const turn = decodeResponsesRequest({
        model: 'flash-1214', instructions: 'System prompt.',
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run check' }] },
          { type: 'reasoning', id: 'rs_0', summary: [{ type: 'summary_text', text: 'Need tool' }], encrypted_content: 'enc_abc' },
          { type: 'function_call', id: 'fc_item_1', call_id: 'call_42', name: 'ping', arguments: '{"host":"local"}' },
          { type: 'function_call_output', call_id: 'call_42', output: 'pong' },
        ],
        tools: [{ type: 'function', name: 'ping', parameters: { type: 'object' } }],
      })
      assert.equal(turn.messages[0].role, 'system')
      assert.equal(turn.messages[3].blocks[0].id, 'call_42')
      assert.equal(turn.messages[3].blocks[0].replayRef, 'fc_item_1')
      assert.equal(turn.messages[4].blocks[0].id, 'call_42')
      const events = [
        { kind: 'start', id: 'resp_7' },
        open(0, { kind: 'reasoning', id: 'rs_1', value: { summary: [], encrypted_content: 'enc_9' } }),
        delta(0, 'thinking', 'Planned step'), close(0),
        open(1, { kind: 'reasoning', id: 'rs_raw', value: '' }), delta(1, 'thinking', 'RAW_DO_NOT_FABRICATE'), close(1),
        open(2, { kind: 'call', id: 'call_99', name: 'lookup', value: '', replayRef: 'fc_custom' }),
        delta(2, 'args', '{"q":"ok"}'), close(2),
        { kind: 'usage', usage: { input: 30, cacheRead: 10, output: 12, reasoning: 4 } },
        { kind: 'finish', reason: 'tool' },
      ]
      const enc = createResponsesStreamEncoder({ model: 'flash-1214', createdAt: 200 })
      const frames = parseFrames(events.flatMap(e => enc.push(e)))
      assert.equal(frames.some(f => f.data === '[DONE]'), false)
      const parsed = frames.map(f => JSON.parse(f.data))
      assert.deepEqual(parsed.map(p => p.sequence_number), parsed.map((_, i) => i))
      assert.deepEqual([parsed[0].type, parsed[1].type, parsed.at(-1).type], ['response.created', 'response.in_progress', 'response.completed'])
      assert.equal(frames.some(f => f.data.includes('RAW_DO_NOT_FABRICATE')), false)
      const agg = aggregateResponsesResponse(events, { model: 'flash-1214', createdAt: 200 })
      assert.equal(agg.output[0].summary[0].text, 'Planned step')
      assert.equal(agg.output[0].encrypted_content, 'enc_9')
      assert.equal(agg.output[1].summary.length, 0)
      assert.equal(agg.output[2].id, 'fc_custom')
      assert.equal(agg.output[2].call_id, 'call_99')
    })

    it('emits response.incomplete / response.failed and rejects invalid 4xx inputs', () => {
      const inc = aggregateResponsesResponse([open(0, { kind: 'text', value: 'cut' }), { kind: 'finish', reason: 'length' }], { model: 'flash-1214' })
      assert.equal(inc.status, 'incomplete')
      assert.equal(inc.incomplete_details.reason, 'max_output_tokens')
      const failEnc = createResponsesStreamEncoder({ model: 'flash-1214' })
      failEnc.push({ kind: 'start', id: 'r_fail' })
      const failed = parseFrames(failEnc.push({ kind: 'error', code: 'STREAM_ABORTED' }))
      assert.equal(failed[0].event, 'response.failed')
      assert.equal(JSON.parse(failed[0].data).response.status, 'failed')
      for (const bad of [
        { model: 'm', n: 2, input: 'hi' },
        { model: 'm', previous_response_id: 'resp_prev', input: 'hi' },
        { model: 'm', input: 'hi', tools: [{ type: 'web_search_preview' }] },
        { model: 'm', input: [{ type: 'function_call_output', output: 'no call_id' }] },
      ]) assert.throws(() => decodeResponsesRequest(bad), e => e instanceof ResponsesCodecError && e.status === 400)
    })
  })

  describe('anthropic-messages.mjs', () => {
    it('decodes /v1/messages preserving system blocks, cache_control, input_schema, pairing, and thinking', () => {
      const turn = decodeMessagesRequest({
        model: 'flash-1214', max_tokens: 4096, thinking: { type: 'enabled', budget_tokens: 2048 },
        system: [{ type: 'text', text: 'Base' }, { type: 'text', text: 'Repo', cache_control: { type: 'ephemeral' } }],
        tools: [{ name: 'read_file', input_schema: { type: 'object', properties: { path: { type: 'string' } } }, cache_control: { type: 'ephemeral' } }],
        messages: [
          { role: 'user', content: 'Open a.ts' },
          { role: 'assistant', content: [{ type: 'thinking', thinking: 'plan', signature: 'sig_abc' }, { type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'a.ts' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok', is_error: false }] },
        ],
      })
      assert.equal(turn.messages[0].blocks.length, 2)
      assert.deepEqual(turn.messages[0].blocks[1].cache, { type: 'ephemeral' })
      assert.deepEqual(turn.tools[0].input_schema, { type: 'object', properties: { path: { type: 'string' } } })
      assert.deepEqual(turn.controls.thinking, { type: 'enabled', budget_tokens: 2048 })
      assert.equal(turn.messages[3].blocks[0].id, 'tu_1')
    })

    it('serializes interleaved parallel tool calls consecutively and preserves thinking/signature/usage', () => {
      const events = [
        { kind: 'start', id: 'msg_42' },
        open(0, { kind: 'reasoning', value: '' }), delta(0, 'thinking', 'signed'), delta(0, 'signature', 'sig_real'), close(0),
        open(1, { kind: 'reasoning', value: '' }), delta(1, 'thinking', 'unsigned'), close(1),
        open(2, { kind: 'reasoning', value: { type: 'redacted_thinking', data: 'opaque' } }), close(2),
        open(3, { kind: 'call', id: 'call_a', name: 'weather', value: '' }),
        open(4, { kind: 'call', id: 'call_b', name: 'clock', value: '' }),
        open(5, { kind: 'call', id: 'call_c', name: 'tz', value: '' }),
        delta(3, 'args', '{"city":'), delta(4, 'args', '{"fmt":'), delta(5, 'args', '{"zone":"UTC"}'), close(5),
        delta(3, 'args', '"NYC"}'), close(3), delta(4, 'args', '"24h"}'), close(4),
        { kind: 'usage', usage: { input: 50, cacheRead: 200, cacheWrite: 80, output: 35 } },
        { kind: 'finish', reason: 'tool' },
      ]
      const enc = createMessagesStreamEncoder({ model: 'flash-1214' })
      const outFrames = parseFrames(events.flatMap(e => enc.push(e)))
      assert.equal(outFrames.some(f => f.data === '[DONE]'), false)
      const sigFrames = outFrames.filter(f => f.data.includes('signature_delta'))
      assert.equal(sigFrames.length, 1)
      assert.equal(JSON.parse(sigFrames[0].data).index, 0)
      const seq = outFrames.filter(f => f.event === 'content_block_start' || f.event === 'content_block_stop').map(f => {
        const p = JSON.parse(f.data)
        return `${f.event}:${p.index}:${p.content_block?.id ?? p.content_block?.type ?? ''}`
      })
      const names = ['thinking', 'thinking', 'redacted_thinking', 'call_a', 'call_b', 'call_c']
      assert.deepEqual(seq, names.flatMap((name, i) => [`content_block_start:${i}:${name}`, `content_block_stop:${i}:`]))
      const md = JSON.parse(outFrames.find(f => f.event === 'message_delta').data)
      assert.equal(md.delta.stop_reason, 'tool_use')
      assert.deepEqual(md.usage, { input_tokens: 50, cache_read_input_tokens: 200, cache_creation_input_tokens: 80, output_tokens: 35 })
      assert.equal(outFrames.at(-1).event, 'message_stop')
      const agg = aggregateMessagesResponse(events, { model: 'flash-1214' })
      assert.equal(agg.content[0].signature, 'sig_real')
      assert.equal('signature' in agg.content[1], false)
      assert.deepEqual(agg.content.slice(3).map(b => [b.id, b.input]), [['call_a', { city: 'NYC' }], ['call_b', { fmt: '24h' }], ['call_c', { zone: 'UTC' }]])
    })

    it('handles pre-commit failover -> post-commit event:error and 4xx request rejections', () => {
      const c1 = createPrecommitBuffer()
      c1.push({ kind: 'start', id: 'msg_failed_cand' })
      assert.equal(c1.push({ kind: 'error', code: 'OVERLOADED', status: 529 }).canFailover, true)
      c1.abortAndDiscard('switch_cand')
      const c2 = createPrecommitBuffer(), enc = createMessagesStreamEncoder({ model: 'flash-1214' }), emitted = []
      for (const ev of [{ kind: 'start', id: 'msg_good_cand' }, open(0, { kind: 'text', value: '' }), delta(0, 'text', 'ok'), { kind: 'error', code: 'MID_STREAM_RESET' }]) {
        for (const outEv of c2.push(ev).events) emitted.push(...enc.push(outEv))
      }
      const frames = parseFrames(emitted)
      assert.equal(frames.some(f => f.data.includes('msg_failed_cand')), false)
      assert.equal(JSON.parse(frames[0].data).message.id, 'msg_good_cand')
      assert.equal(frames.at(-1).event, 'error')
      assert.equal(frames.some(f => f.event === 'message_stop' || f.data === '[DONE]'), false)
      for (const bad of [
        { model: 'm', max_tokens: 100, n: 2, messages: [{ role: 'user', content: 'hi' }] },
        { model: 'm', max_tokens: 0, messages: [{ role: 'user', content: 'hi' }] },
        { model: 'm', max_tokens: 1024, thinking: { type: 'enabled', budget_tokens: 2048 }, messages: [{ role: 'user', content: 'hi' }] },
        { model: 'm', max_tokens: 100, thinking: { type: 'enabled', budget_tokens: 512 }, messages: [{ role: 'user', content: 'hi' }] },
        { model: 'm', max_tokens: 100, messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'unknown' }] }] },
        { model: 'm', max_tokens: 100, tools: [{ type: 'web_search_20250305', name: 'ws' }], messages: [{ role: 'user', content: 'hi' }] },
      ]) assert.throws(() => decodeMessagesRequest(bad), e => e instanceof MessagesCodecError && e.status === 400)
    })
  })

  const start = { kind: 'start', id: 's' }, finish = { kind: 'finish', reason: 'stop' }
  const tool = value => open(0, { kind: 'call', id: 'c', name: 'lookup', value })
  const usage = usage => ({ kind: 'usage', usage })
  const opts = { model: 'm', includeUsage: true, created: 1, createdAt: 1 }
  const text = open(0, { kind: 'text', value: 'A' })

  for (const [wire, create, aggregate, errorEvent] of [
    ['chat', createChatStreamEncoder, aggregateChatCompletion, undefined],
    ['responses', createResponsesStreamEncoder, aggregateResponsesResponse, 'response.failed'],
    ['messages', createMessagesStreamEncoder, aggregateMessagesResponse, 'error'],
  ]) {
    const both = events => {
      const enc = create(opts), chunks = events.flatMap(e => enc.push(e))
      const frames = parseFrames([new TextEncoder().encode('\uFEFF' + chunks.join(''))])
      const json = aggregate(events, opts)
      assert.deepEqual(enc.finalResponse, json)
      return [json, frames.filter(f => f.data !== '[DONE]').map(f => JSON.parse(f.data))]
    }
    it(wire + ' preserves object, empty placeholder and fragmented arguments in SSE and JSON', () => {
      for (const [initial, parts, expected] of [
        [{ city: 'NYC' }, [], '{"city":"NYC"}'], [{}, [], '{}'],
        [{}, ['{ "x":', ' 1 }'], '{ "x": 1 }'], ['{"a":', ['2}'], '{"a":2}'],
      ]) {
        const [json, frames] = both([start, tool(initial), ...parts.map(p => delta(0, 'args', p)), close(0), { kind: 'finish', reason: 'tool' }])
        const args = frames.map(f => f.choices?.[0]?.delta.tool_calls?.[0].function.arguments ??
          (f.type === 'response.function_call_arguments.delta' ? f.delta : f.delta?.partial_json)).join('')
        assert.equal(args, expected)
        if (wire === 'messages') assert.deepEqual(json.content[0].input, JSON.parse(expected))
        else assert.equal(json.output?.[0].arguments ?? json.choices[0].message.tool_calls[0].function.arguments, expected)
      }
    })
    it(wire + ' terminates once on malformed calls, invalid order and non-retryable failures', () => {
      for (const invalid of [
        [{ kind: 'error', code: 'CONTEXT_TOO_LONG' }], [{ kind: 'error', code: 'FORBIDDEN', status: 403 }],
        [start], [text, text], [text, close(0), text], [text, close(0), delta(0, 'text', 'B')],
        [text, delta(0, 'args', '{}')], [tool({}), delta(0, 'text', 'B')], [delta(0, 'text', 'B')],
        [close(0)], [text, close(0), close(0)], [tool(''), close(0)], [tool('[]'), close(0)],
        [tool('{"a":'), finish], [tool({}), delta(0, 'args', '{'), close(0)],
      ]) {
        const enc = create(opts), events = [start, ...invalid]
        for (const event of events.slice(0, -1)) enc.push(event)
        const last = events.at(-1), errors = parseFrames(enc.push(last))
        assert.equal(errors.length, 1)
        assert.equal(errors[0].event, errorEvent)
        const payload = JSON.parse(errors[0].data), err = payload.error ?? payload.response.error
        const code = err.code ?? err.message
        if (last.kind === 'error') {
          assert.equal(createPrecommitBuffer().push(last).canFailover, false)
          assert.equal(code, last.code)
        }
        assert.ok(enc.finished)
        assert.deepEqual(enc.push(finish), [])
        assert.throws(() => aggregate([...events, finish], opts), { status: last.status ?? 502, code })
      }
    })
    it(wire + ' merges partial usage, respects zero and distinguishes unknown input', () => {
      const [json, frames] = both([start, open(0, { kind: 'text', value: '' }), usage({ input: 10, cacheRead: 40, cacheWrite: 7 }),
        delta(0, 'text', 'A'), usage({ output: 3, cacheWrite: 0 }), { ...finish, stopSequence: '!' }])
      const last = frames.at(wire === 'messages' ? -2 : -1)
      assert.deepEqual(last.response?.usage ?? last.usage, json.usage)
      if (wire === 'messages') {
        assert.equal(frames[0].message.usage.input_tokens, 10)
        assert.equal(frames[0].message.usage.cache_read_input_tokens, 40)
        assert.deepEqual(json.usage, { input_tokens: 10, cache_read_input_tokens: 40, cache_creation_input_tokens: 0, output_tokens: 3 })
        assert.deepEqual(last.delta, { stop_reason: 'stop_sequence', stop_sequence: '!' })
        assert.equal(json.stop_sequence, '!')
        assert.equal(both([start, finish])[0].stop_reason, 'end_turn')
      } else {
        assert.equal(json.status ?? json.choices[0].finish_reason, wire === 'chat' ? 'stop' : 'completed')
        assert.equal(json.usage.total_tokens, 53)
        assert.equal((json.usage.prompt_tokens_details ?? json.usage.input_tokens_details).cached_tokens, 40)
        const [partial, chunks] = both([usage({ cacheRead: 40, output: 3 }), finish])
        assert.deepEqual(chunks.at(-1).response?.usage ?? chunks.at(-1).usage, partial.usage)
        for (const key of ['input_tokens', 'prompt_tokens', 'total_tokens']) assert.ok(!(key in partial.usage))
      }
    })
  }

  it('resolves previous history or continuation and retains only allowed Messages headers', () => {
    for (const stream of [true, false]) {
      const body = { stream, model: 'm', input: 'more', previous_response_id: 'r' }
      const history = [{ role: 'assistant', blocks: [{ kind: 'text', value: 'before' }] }]
      for (const result of [null, false, true, undefined]) {
        assert.throws(() => decodeResponsesRequest(body, { resolvePreviousResponse: () => result }), { status: 400 })
      }
      assert.deepEqual(decodeResponsesRequest(body, { resolvePreviousResponse: () => history }).messages[0], history[0])
      assert.equal(decodeResponsesRequest(body, { resolvePreviousResponse: () => ({ continuation: 'ref' }) }).continuation, 'ref')
      const headers = { 'Anthropic-Version': '2023-06-01', 'anthropic-beta': 'abc', authorization: 'omit' }
      const req = { stream, model: 'm', max_tokens: 1, cache_control: { type: 'ephemeral' }, messages: [{ role: 'user', content: 'hi' }] }
      const { controls } = decodeMessagesRequest(req, { headers })
      assert.deepEqual(controls, { stream, maxTokens: 1, anthropicVersion: '2023-06-01', anthropicBeta: 'abc', cacheControl: req.cache_control })
    }
  })

  it('allows only explicit transient failures before charge, abort or commit', () => {
    const buf = createPrecommitBuffer(), transient = { code: 'OVERLOADED', status: 529 }
    for (const hint of [undefined, {}, { code: 'UNKNOWN' }, { code: 'CONTEXT_TOO_LONG' }, { code: 'CONTEXT_TOO_LONG', status: 503 },
      { status: 403 }, { ...transient, status: 403 }, { ...transient, charged: true }]) assert.equal(buf.canSilentFailover(hint), false)
    assert.equal(buf.canSilentFailover(transient), true)
    buf.push(usage({ input: 10, cacheRead: 40 }))
    buf.push(usage({ input: 0, output: 3 }))
    assert.deepEqual(buf.latestUsage, { input: 0, cacheRead: 40, output: 3 })
    assert.equal(buf.canSilentFailover(transient), false)
    const aborted = createPrecommitBuffer()
    aborted.abortAndDiscard()
    assert.equal(aborted.canSilentFailover(transient), false)
  })

  it('strips one BOM equally for text and byte inputs, including after reset', () => {
    const raw = '\uFEFF\uFEFFdata: a\n\n', parser = createSseParser()
    for (const chunk of [new TextEncoder().encode(raw), raw, new TextEncoder().encode(raw)]) {
      assert.deepEqual(parser.push(chunk), [])
      parser.reset()
    }
  })
}
