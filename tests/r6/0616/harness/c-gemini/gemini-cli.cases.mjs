import assert from 'node:assert/strict'
import { launch } from '../../../0615/t3-harness/gateway-fixtures.mjs'
import { createFullGatewayOptions } from '../../../../../subscription/harness/gateway-codecs.mjs'
import * as gemini from '../../../../../subscription/harness/gemini-generate.mjs'

// Upstream basis: google-gemini/gemini-cli @ 65067659da4db7a7f354379b7aa118b3cf2b749a
// - modelConfigService.ts:501-512 falls back unknown chat models to `chat-base`
// - defaultModelConfigs.ts:23-42 defines `chat-base` (temperature: 1, topP: 0.95, topK: 64, thinkingConfig: { includeThoughts: true })
// - models.ts:615-635 treats non-`gemini-*` models as modern; geminiChat.ts:1479-1519 injects
//   `thoughtSignature: 'skip_thought_signature_validator'` on the first model functionCall per turn
const customModel = 'deepseek-v4.1-flash-1214'
const prefix = '/v1beta/models/' + customModel + ':'
const google = token => ({ authorization: null, 'x-goog-api-key': token })

const systemInstruction = { role: 'user', parts: [{ text: 'You are Gemini CLI. Use local tools.' }] }
const tools = [{ functionDeclarations: [
  {
    name: 'read_file',
    description: 'Reads a specified file.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to file' },
        start_line: { type: 'integer', minimum: 1 },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'activate_skill',
    description: 'Activates a skill (zodToJsonSchema shape).',
    parametersJsonSchema: {
      type: 'object',
      properties: { name: { type: 'string', enum: ['git-status'] } },
      required: ['name'],
      additionalProperties: false,
      $schema: 'http://json-schema.org/draft-07/schema#',
    },
  },
] }]

const chatBaseConfig = { temperature: 1, topP: 0.95, topK: 64, thinkingConfig: { includeThoughts: true } }
const prompt = { role: 'user', parts: [{ text: 'Inspect README and run git-status skill.' }] }
const call1 = { functionCall: { id: 'call_1', name: 'read_file', args: { file_path: 'README.md', start_line: 1 } } }
const call2 = { functionCall: { id: 'call_2', name: 'activate_skill', args: { name: 'git-status' } } }
const resp1 = { functionResponse: { id: 'call_1', name: 'read_file', response: { output: '# Smart Flash' } } }
const resp2 = { functionResponse: { id: 'call_2', name: 'activate_skill', response: { output: 'branch=main clean' } } }
const withSkip = part => ({ ...part, thoughtSignature: 'skip_thought_signature_validator' })

function readSse(wire) {
  assert.doesNotMatch(wire, /event:|\[DONE\]/)
  return wire.trimEnd().split('\n\n').map(frame => {
    assert.ok(frame.startsWith('data: '))
    return JSON.parse(frame.slice(6))
  })
}

function gateway(t, run, row = { id: customModel, capabilities: { wires: ['gemini'], toolWires: ['gemini'] } }) {
  const defaults = createFullGatewayOptions()
  return launch(t, run, createFullGatewayOptions({ ...defaults.codecs, gemini }, { listModels: () => [row] }))
}

export function registerGeminiCli(test) {
  test('Gemini CLI chat-base fallback completes a two-round tool loop without fabricating thinking or usage', async t => {
    for (const row of [
      { id: customModel, capabilities: { wires: ['gemini'], toolWires: ['gemini'] } },
      { id: customModel, capabilities: { wires: ['gemini'], toolWires: ['gemini'], streaming: true, reasoning: false },
        policy: { gemini: { toolChoices: ['required', 'function'], thinkingModes: [] } } },
    ]) {
      const { send, calls, token } = await gateway(t, async function* (turn) {
        const toolResults = turn.messages.filter(m => m.role === 'tool').length
        if (toolResults === 0) {
          // Round 1: emit hidden reasoning and a tool call with NO usage event; gateway must not fabricate thoughts or usage.
          yield { kind: 'start', id: 'round-1' }
          yield { kind: 'open', index: 0, block: { kind: 'reasoning', value: 'INTERNAL_THOUGHT' } }
          yield { kind: 'delta', index: 0, field: 'thinking', data: 'INTERNAL_THOUGHT' }
          yield { kind: 'close', index: 0 }
          yield { kind: 'open', index: 1, block: { kind: 'call', id: 'call_1', name: 'read_file', value: {} } }
          yield { kind: 'delta', index: 1, field: 'args', data: '{"file_path":"README.md","start_line":1}' }
          yield { kind: 'close', index: 1 }
          yield { kind: 'finish', reason: 'tool' }
          return
        }
        if (toolResults === 1) {
          // Round 2: emit a second tool call with real non-reasoning usage.
          yield { kind: 'start', id: 'round-2' }
          yield { kind: 'open', index: 0, block: { kind: 'call', id: 'call_2', name: 'activate_skill', value: { name: 'git-status' } } }
          yield { kind: 'close', index: 0 }
          yield { kind: 'usage', usage: { input: 30, output: 10 } }
          yield { kind: 'finish', reason: 'tool' }
          return
        }
        // Round 3: final answer after two completed tool rounds.
        yield { kind: 'start', id: 'round-3' }
        yield { kind: 'open', index: 0, block: { kind: 'text', value: 'README ready; ' } }
        yield { kind: 'delta', index: 0, field: 'text', data: 'branch is main.' }
        yield { kind: 'close', index: 0 }
        yield { kind: 'usage', usage: { input: 50, output: 5 } }
        yield { kind: 'finish', reason: 'stop' }
      }, row)
      const headers = google(token)
      const base = { systemInstruction, tools, generationConfig: chatBaseConfig }

      // Turn 1: default Gemini CLI chat-base request
      const r1 = await send(prefix + 'streamGenerateContent?alt=sse', { ...base, contents: [prompt] }, headers)
      assert.equal(r1.status, 200)
      const wire1 = await r1.text()
      assert.doesNotMatch(wire1, /INTERNAL_THOUGHT|thoughtSignature|"thought"|thoughtsTokenCount|usageMetadata/)
      assert.deepEqual(readSse(wire1), [
        { candidates: [{ index: 0, content: { role: 'model', parts: [call1] } }] },
        { candidates: [{ index: 0, finishReason: 'STOP' }] },
      ])

      // Turn 2: Gemini CLI replays call_1 with skip_thought_signature_validator + functionResponse 1
      const turn2Contents = [prompt, { role: 'model', parts: [withSkip(call1)] }, { role: 'user', parts: [resp1] }]
      const r2 = await send(prefix + 'streamGenerateContent?alt=sse', { ...base, contents: turn2Contents }, headers)
      assert.equal(r2.status, 200)
      const wire2 = await r2.text()
      assert.doesNotMatch(wire2, /thoughtSignature|"thought"|thoughtsTokenCount/)
      assert.deepEqual(readSse(wire2), [
        { candidates: [{ index: 0, content: { role: 'model', parts: [call2] } }] },
        { candidates: [{ index: 0, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 10, totalTokenCount: 40 } },
      ])

      // Turn 3: Gemini CLI replays both model tool turns with skip_thought_signature_validator + both responses
      const turn3Contents = [...turn2Contents, { role: 'model', parts: [withSkip(call2)] }, { role: 'user', parts: [resp2] }]
      const r3 = await send(prefix + 'streamGenerateContent?alt=sse', { ...base, contents: turn3Contents }, headers)
      assert.equal(r3.status, 200)
      const wire3 = await r3.text()
      assert.doesNotMatch(wire3, /thoughtSignature|"thought"|thoughtsTokenCount/)
      assert.deepEqual(readSse(wire3), [
        { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'README ready; ' }] } }] },
        { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'branch is main.' }] } }] },
        { candidates: [{ index: 0, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 5, totalTokenCount: 55 } },
      ])

      // Also verify unary :generateContent on Turn 3
      const unary = await send(prefix + 'generateContent', { ...base, contents: turn3Contents }, headers)
      assert.equal(unary.status, 200)
      const finalJson = await unary.json()
      assert.deepEqual(finalJson, {
        candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'README ready; ' }, { text: 'branch is main.' }] } }],
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 5, totalTokenCount: 55 },
      })

      assert.equal(calls.length, 4)
      assert.deepEqual(calls[0].controls, { stream: true, temperature: 1, topP: 0.95, topK: 64 })
      assert.deepEqual(calls[2].messages.map(m => m.role), ['system', 'user', 'assistant', 'tool', 'assistant', 'tool'])
      assert.doesNotMatch(JSON.stringify(calls), /skip_thought_signature_validator|includeThoughts/)
    }
  })

  test('Gemini countTokens accepts direct and wrapped chat-base two-round requests without starting inference', async t => {
    const { send, calls, token } = await gateway(t, async function* () {
      assert.fail('countTokens must not invoke the engine')
    })
    const headers = google(token)
    const twoRoundWithSkip = [
      prompt,
      { role: 'model', parts: [withSkip(call1)] },
      { role: 'user', parts: [resp1] },
      { role: 'model', parts: [withSkip(call2)] },
      { role: 'user', parts: [resp2] },
    ]
    const twoRoundPlain = [
      prompt,
      { role: 'model', parts: [call1] },
      { role: 'user', parts: [resp1] },
      { role: 'model', parts: [call2] },
      { role: 'user', parts: [resp2] },
    ]

    const directSkip = await send(prefix + 'countTokens', { contents: twoRoundWithSkip }, headers)
    const directPlain = await send(prefix + 'countTokens', { contents: twoRoundPlain }, headers)
    assert.equal(directSkip.status, 200)
    assert.equal(directPlain.status, 200)
    assert.equal(directSkip.headers.get('x-smart-flash-token-count'), 'estimate-v1')
    const skipTokens = (await directSkip.json()).totalTokens
    const plainTokens = (await directPlain.json()).totalTokens
    assert.ok(skipTokens > 0)
    assert.equal(skipTokens, plainTokens)

    const wrapped = await send(prefix + 'countTokens', {
      generateContentRequest: {
        model: 'models/' + customModel,
        systemInstruction,
        tools,
        generationConfig: chatBaseConfig,
        contents: twoRoundWithSkip,
      },
    }, headers)
    assert.equal(wrapped.status, 200)
    assert.equal(wrapped.headers.get('x-smart-flash-token-count'), 'estimate-v1')
    const wrappedTokens = (await wrapped.json()).totalTokens
    assert.ok(wrappedTokens > skipTokens)

    const disabledBudget = await send(prefix + 'countTokens', {
      generateContentRequest: {
        contents: [prompt],
        generationConfig: { temperature: 0.3, maxOutputTokens: 16000, thinkingConfig: { thinkingBudget: 0 } },
      },
    }, headers)
    assert.equal(disabledBudget.status, 200)
    assert.ok((await disabledBudget.json()).totalTokens > 0)
    const picture = await send(prefix + 'countTokens', { contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }] }] }, headers)
    assert.equal(picture.status, 200)

    for (const [body, expectedMessage] of [
      [{ generateContentRequest: { contents: [prompt], generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: 8192 } } } }, 'UNSUPPORTED THINKING'],
      [{ generateContentRequest: { contents: [prompt], generationConfig: { thinkingConfig: { thinkingBudget: -1 } } } }, 'UNSUPPORTED THINKING'],
      [{ generateContentRequest: { contents: [prompt], generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' } } } }, 'UNSUPPORTED THINKING'],
      [{ generateContentRequest: { contents: [prompt], generationConfig: { thinkingConfig: { thinkingBudget: -2 } } } }, 'INVALID THINKING BUDGET'],
      [{ contents: [prompt, { role: 'model', parts: [{ ...call1, thoughtSignature: 'SENTINEL' }] }, { role: 'user', parts: [resp1] }] }, 'invalid request'],
      [{ contents: [{ role: 'user', parts: [{ inlineData: { data: 'SENTINEL' } }] }] }, 'invalid request'],
    ]) {
      const denied = await send(prefix + 'countTokens', body, headers)
      assert.equal(denied.status, 400)
      const payload = await denied.json()
      assert.equal(payload.error.status, 'INVALID_ARGUMENT')
      assert.equal(payload.error.message, expectedMessage)
      assert.doesNotMatch(JSON.stringify(payload), /SENTINEL/)
    }
    assert.equal(calls.length, 0)
  })

  test('Gemini HTTP allows utility disabled thinkingConfig and rejects unsupported semantic requirements', async t => {
    const { send, calls, token } = await gateway(t, async function* () {
      yield { kind: 'start', id: 'ok' }
      yield { kind: 'open', index: 0, block: { kind: 'text', value: 'ok' } }
      yield { kind: 'close', index: 0 }
      yield { kind: 'finish', reason: 'stop' }
    })
    const headers = google(token)

    // Utility presets (prompt-completion / edit-corrector) and unspecified default pass
    for (const generationConfig of [
      { temperature: 0.3, maxOutputTokens: 16000, thinkingConfig: { thinkingBudget: 0 } },
      { thinkingConfig: { includeThoughts: false, thinkingBudget: 0 } },
      { thinkingConfig: { thinkingLevel: 'THINKING_LEVEL_UNSPECIFIED' } },
    ]) {
      const ok = await send(prefix + 'generateContent', { contents: [prompt], generationConfig }, headers)
      assert.equal(ok.status, 200)
      const json = await ok.json()
      assert.equal(json.usageMetadata, undefined)
      assert.deepEqual(json.candidates[0].content.parts, [{ text: 'ok' }])
    }
    assert.equal(calls.length, 3)

    // Active thinking requirements (chat-base-2.5, classifier, automatic -1, chat-base-3) and invalid inputs are rejected
    for (const [body, expectedMessage] of [
      [{ contents: [prompt], generationConfig: { ...chatBaseConfig, thinkingConfig: { includeThoughts: true, thinkingBudget: 8192 } } }, 'UNSUPPORTED THINKING'],
      [{ contents: [prompt], generationConfig: { maxOutputTokens: 1024, thinkingConfig: { thinkingBudget: 512 } } }, 'UNSUPPORTED THINKING'],
      [{ contents: [prompt], generationConfig: { thinkingConfig: { thinkingBudget: -1 } } }, 'UNSUPPORTED THINKING'],
      [{ contents: [prompt], generationConfig: { ...chatBaseConfig, thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' } } }, 'UNSUPPORTED THINKING'],
      [{ contents: [prompt], generationConfig: { thinkingConfig: { thinkingBudget: -2 } } }, 'INVALID THINKING BUDGET'],
      [{ contents: [prompt], generationConfig: { thinkingConfig: { includeThoughts: 'yes' } } }, 'INVALID THINKING'],
      [{ contents: [prompt], generationConfig: { thinkingConfig: { SENTINEL: true } } }, 'INVALID THINKING'],
      [{ contents: [prompt], generationConfig: { thinkingConfig: { thinkingBudget: 0, thinkingLevel: 'LOW' } } }, 'INVALID THINKING'],
      [{ contents: [prompt, { role: 'model', parts: [{ ...call1, thoughtSignature: 'SENTINEL' }] }, { role: 'user', parts: [resp1] }] }, 'invalid request'],
      [{ contents: [prompt, { role: 'model', parts: [{ text: 'hi', thoughtSignature: 'skip_thought_signature_validator' }] }] }, 'invalid request'],
      [{ contents: [prompt, { role: 'model', parts: [{ thought: true, text: 'SENTINEL' }] }] }, 'invalid request'],
      [{ contents: [prompt], safetySettings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' }] }, 'UNSUPPORTED PARAMETER'],
      [{ contents: [prompt], cachedContent: 'cachedContents/SENTINEL' }, 'UNSUPPORTED PARAMETER'],
      [{ contents: [prompt], tools: [{ googleSearch: {} }] }, 'invalid request'],
      [{ contents: [prompt], tools: [{ urlContext: {} }] }, 'invalid request'],
      [{ contents: [prompt], generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } }, 'invalid request'],
    ]) {
      const denied = await send(prefix + 'streamGenerateContent?alt=sse', body, headers)
      assert.equal(denied.status, 400)
      const payload = await denied.json()
      assert.equal(payload.error.status, 'INVALID_ARGUMENT')
      assert.equal(payload.error.message, expectedMessage)
      assert.doesNotMatch(JSON.stringify(payload), /SENTINEL/)
    }
    assert.equal(calls.length, 3)
  })
}
