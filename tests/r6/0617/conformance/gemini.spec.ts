import assert from 'node:assert/strict'
import { test } from 'vitest'
import { checkTurn, loopback } from './loopback.ts'
import { stream } from './sse.ts'
import { fn, geminiPath, json, model, prompt, textReply, toolReply } from './transcripts.ts'

test('Gemini CLI v1beta uses the API-key header and consumes JSON, SSE, array and count framing', () =>
  loopback(async ({ issue, engine, sends }) => {
    const gemini = issue('gemini-cli', 'gemini')
    assert.deepEqual(Object.keys(gemini.headers), ['x-goog-api-key'])
    assert.match(gemini.guide.snippet, /GEMINI_API_KEY_AUTH_MECHANISM='x-goog-api-key'/)
    assert.match(gemini.guide.snippet, /GOOGLE_GENAI_API_VERSION='v1beta'/)
    const tools = [{ functionDeclarations: [{ name: 'read', parameters: {
      type: 'OBJECT', properties: { path: { type: 'STRING' } }, required: ['path'],
    } }] }]
    const first = { ...prompt.gemini, tools, generationConfig: { maxOutputTokens: 256, temperature: 0 } }
    const count = await gemini.post({ generateContentRequest: { model: 'models/' + model, ...first } }, geminiPath + ':countTokens')
    assert.equal(count.headers.get('x-smart-flash-token-count'), 'estimate-v1')
    assert.ok((await json(count)).totalTokens > 0)
    assert.equal(sends.length, 0)
    engine.reply = () => toolReply()
    const response = await json(await gemini.post(first))
    const call = { functionCall: { id: 'call_a', name: 'read', args: { path: 'a' } } }
    const usageMetadata = { promptTokenCount: 10, cachedContentTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 13 }
    assert.deepEqual(response, { candidates: [
      { index: 0, finishReason: 'STOP', content: { role: 'model', parts: [call] } },
    ], usageMetadata })
    checkTurn(sends[0], 'gemini-cli', 'gemini')
    assert.deepEqual(sends[0].tools, [{ type: 'function', ...fn }])
    assert.deepEqual(sends[0].controls, { stream: false, maxTokens: 256, temperature: 0 })
    const { name, id } = call.functionCall
    const output = { output: 'main' }
    const next = { ...first, contents: [
      ...first.contents, response.candidates[0].content,
      { role: 'user', parts: [{ functionResponse: { id, name, response: output } }] },
    ] }
    engine.reply = () => textReply()
    const path = geminiPath + ':streamGenerateContent'
    const expected = [
      { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'main' }] } }] },
      { candidates: [{ index: 0, finishReason: 'STOP' }], usageMetadata },
    ]
    assert.deepEqual(await stream(await gemini.post(next, path + '?alt=sse')), expected)
    assert.deepEqual(await json(await gemini.post(next, path)), expected)
    assert.equal(sends.length, 3)
    for (const turn of sends.slice(1)) {
      assert.equal(turn.controls?.stream, true)
      assert.deepEqual(turn.messages.slice(-2), [
        { role: 'assistant', blocks: [{ kind: 'call', name, id, value: { path: 'a' } }] },
        { role: 'tool', blocks: [{ kind: 'result', name, id, value: output }] },
      ])
    }
  }))
