import assert from 'node:assert/strict'
import { decodeChatRequest, ChatCodecError } from '../../../subscription/harness/openai-chat.mjs'
import { decodeResponsesRequest } from '../../../subscription/harness/openai-responses.mjs'
import { decodeMessagesRequest } from '../../../subscription/harness/anthropic-messages.mjs'
import { decodeText } from '../../../subscription/harness/text-codecs.mjs'
import { checkModelControls } from '../../../subscription/harness/model-controls.mjs'
import { createGateway, createFullGatewayOptions } from '../../../subscription/harness/gateway-server.mjs'
import { toChatRequest } from '../../../subscription/gateway-request.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { describeModel } from '../../../subscription/profiles/gateway-policy.ts'

const MODEL = 'deepseek-v4.1-flash-1214', messages = [{ role: 'user', content: 'hi' }]
const product = getCatalogProfile('go')
const ollama = getCatalogProfile('ollama')
const goBinding = { id: MODEL, target: { model: 'deepseek-v4.1-flash' }, product }
const ollamaBinding = { id: MODEL, target: { model: 'deepseek-v4.1-flash:1214' }, product: ollama }
const flashRow = describeModel(MODEL, [{ product, target: { model: 'deepseek-v4.1-flash' } }], ['chat', 'messages', 'responses'])
const plainRow = { id: MODEL, capabilities: { wires: ['chat'], streaming: true, reasoning: false }, policy: { chat: {} } }
const denied = (fn, code) => assert.throws(fn, { status: 400, code })

export function registerEnableThinking(test) {
  test('Chat enable_thinking true/false decodes cleanly and composes with reasoning_effort', () => {
    const bare = decodeChatRequest({ model: MODEL, messages, enable_thinking: true })
    assert.deepEqual(bare.controls.reasoning, { enabled: true })
    assert.equal(bare.controls.reasoningEffort, undefined)
    assert.equal(bare.controls.thinking, undefined)
    assert.equal(checkModelControls(bare, flashRow).reasoningField, 'reasoning_content')
    assert.deepEqual(toChatRequest(bare, goBinding).thinking, { type: 'enabled' })
    assert.equal(toChatRequest(bare, goBinding).reasoning_effort, undefined)
    assert.equal(toChatRequest(bare, ollamaBinding).reasoning_effort, undefined)

    for (const effort of ['low', 'medium', 'high']) {
      const turn = decodeChatRequest({ model: MODEL, messages, enable_thinking: true, reasoning_effort: effort })
      assert.deepEqual(turn.controls.reasoning, { enabled: true, effort })
      assert.equal(turn.controls.reasoningEffort, effort)
      assert.equal(checkModelControls(turn, flashRow).reasoningField, 'reasoning_content')
      const goReq = toChatRequest(turn, goBinding)
      assert.deepEqual([goReq.reasoning_effort, goReq.thinking], [effort, { type: 'enabled' }])
      const ollamaReq = toChatRequest(turn, ollamaBinding)
      assert.deepEqual([ollamaReq.reasoning_effort, ollamaReq.thinking], [effort, undefined])
    }

    const off = decodeChatRequest({ model: MODEL, messages, enable_thinking: false })
    assert.deepEqual(off.controls.reasoning, { enabled: false })
    assert.deepEqual([off.controls.reasoningEffort, off.controls.thinking], [undefined, undefined])
    assert.equal(checkModelControls(off, flashRow).reasoningField, undefined)
    assert.equal(checkModelControls(off, plainRow).turn, off)
    const offReq = toChatRequest(off, goBinding)
    assert.deepEqual([offReq.thinking, offReq.reasoning_effort], [{ type: 'disabled' }, undefined])
    assert.equal(toChatRequest(off, ollamaBinding).reasoning_effort, 'none')
  })

  test('Chat enable_thinking rejects non-booleans, conflicts, and non-chat wires', () => {
    for (const bad of ['true', 'false', 1, 0, null, {}, []]) {
      assert.throws(() => decodeChatRequest({ model: MODEL, messages, enable_thinking: bad }),
        e => e instanceof ChatCodecError && e.status === 400 && e.code === 'INVALID_REASONING')
    }
    for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']) {
      denied(() => decodeChatRequest({ model: MODEL, messages, enable_thinking: false, reasoning_effort: effort }), 'INVALID_REASONING')
    }
    denied(() => decodeChatRequest({ model: MODEL, messages, enable_thinking: true, reasoning_effort: 'none' }), 'INVALID_REASONING')
    denied(() => decodeChatRequest({ model: MODEL, messages, enable_thinking: true, reasoning_effort: 'bogus' }), 'INVALID_REASONING_EFFORT')
    denied(() => decodeChatRequest({ model: MODEL, messages, enable_thinking: false, reasoning_effort: 'bogus' }), 'INVALID_REASONING_EFFORT')
    denied(() => decodeResponsesRequest({ model: MODEL, input: 'hi', enable_thinking: true }), 'UNSUPPORTED_PARAMETER')
    denied(() => decodeMessagesRequest({ model: MODEL, messages, max_tokens: 64, enable_thinking: true }), 'UNSUPPORTED_PARAMETER')
    denied(() => decodeText('chat', { model: MODEL, messages, enable_thinking: true }), 'UNSUPPORTED_PARAMETER')
  })

  test('model-controls enforces enable_thinking against reasoning capability with zero silent drop', () => {
    const on = decodeChatRequest({ model: MODEL, messages, enable_thinking: true })
    const onHigh = decodeChatRequest({ model: MODEL, messages, enable_thinking: true, reasoning_effort: 'high' })
    const onXhigh = decodeChatRequest({ model: MODEL, messages, enable_thinking: true, reasoning_effort: 'xhigh' })
    for (const row of [plainRow, { id: MODEL, policy: { chat: {} } },
      { id: MODEL, capabilities: { reasoning: false }, policy: { chat: { thinkingModes: ['enabled', 'high'] } } },
      { id: MODEL, policy: { responses: { thinkingModes: ['enabled', 'high'] } } }]) {
      denied(() => checkModelControls(on, row), 'UNSUPPORTED_REASONING')
      denied(() => checkModelControls(onHigh, row), 'UNSUPPORTED_REASONING')
    }
    denied(() => checkModelControls(onXhigh, flashRow), 'UNSUPPORTED_REASONING')
    denied(() => checkModelControls({ ...on, controls: { reasoning: { enabled: 'yes' } } }, flashRow), 'INVALID_REASONING')
  })

  test('live loopback gateway accepts CodeBuddy enable_thinking on Flash and rejects invalid/non-reasoning pre-engine', async () => {
    let activeRow = flashRow, engineCalls = 0
    const engine = { async *run(turn) {
      engineCalls++
      assert.equal(toChatRequest(turn, goBinding).model, 'deepseek-v4.1-flash')
      yield { kind: 'start', id: 'chatcmpl_et' }; yield { kind: 'open', index: 0, block: { kind: 'text', value: 'ET_OK' } }
      yield { kind: 'close', index: 0 }; yield { kind: 'finish', reason: 'stop' }
    } }
    const gw = await createGateway(engine, createFullGatewayOptions({ listModels: () => [activeRow] }))
    try {
      const token = gw.issueToken('codebuddy')
      const post = body => fetch(gw.baseUrl + '/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify({ model: MODEL, messages, stream: true, stream_options: { include_usage: true }, ...body }),
      })
      for (const body of [{ enable_thinking: true, reasoning_effort: 'high' }, { enable_thinking: true }, { enable_thinking: false }]) {
        const res = await post(body)
        assert.equal(res.status, 200)
        assert.match(await res.text(), /ET_OK/)
      }
      for (const [body, code] of [[{ enable_thinking: 'true' }, 'INVALID_REASONING'],
        [{ enable_thinking: 1 }, 'INVALID_REASONING'], [{ enable_thinking: false, reasoning_effort: 'high' }, 'INVALID_REASONING']]) {
        const res = await post(body)
        assert.equal(res.status, 400)
        assert.equal((await res.json()).error.code, code)
      }
      activeRow = plainRow
      const nonReason = await post({ enable_thinking: true })
      assert.equal(nonReason.status, 400)
      assert.equal((await nonReason.json()).error.code, 'UNSUPPORTED_REASONING')
      assert.equal((await post({ enable_thinking: false })).status, 200)
      assert.equal(engineCalls, 4)
    } finally {
      await gw.close()
    }
  })
}
