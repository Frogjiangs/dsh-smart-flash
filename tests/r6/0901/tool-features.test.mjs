// What people do in a coding tool besides chatting: look at a picture, open a PDF, search the web, start sub-agents, shorten the chat.
// Every case below failed with the real program. A tool sends the whole conversation again each time, so one refused block ends it.
import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeChatRequest } from '../../../subscription/harness/openai-chat.mjs'
import { decodeGeminiRequest } from '../../../subscription/harness/gemini-generate.mjs'
import { decodeMessagesRequest } from '../../../subscription/harness/anthropic-messages.mjs'
import { decodeResponsesRequest } from '../../../subscription/harness/openai-responses.mjs'
import { toChatRequest } from '../../../subscription/gateway-request.ts'
import { createFullGatewayOptions, gemini } from '../../../subscription/harness/index.mjs'
import { echo, launch } from '../0615/t3-harness/gateway-fixtures.mjs'
import { ownerFixture } from '../0617/owner/fixture.ts'
import { panelLaunch } from '../../../subscription/harness/templates/launchers.mjs'
import { renderHarnessPlan } from '../../../subscription/harness/templates/index.mjs'

const model = 'deepseek-v4.1-flash-1214', data = 'iVBORw0KGgo=', url = 'data:image/png;base64,' + data
const sent = (decode, wire, body) => toChatRequest({ ...decode({ model, ...body }), model, wire }, { target: { model } }).messages
// Pictures for an account whose model takes them: pictures.test.mjs.
const noImage = /takes no images/, noFile = /PDFs and binary attachments are not sent directly/i
const flat = messages => messages.map(m => [m.role, m.content ?? m.tool_calls.map(c => c.id).join()])

test('a picture from the user becomes a note in every protocol, and the words around it stay', () => {
  const ask = 'what is this', cases = [
    [decodeChatRequest, 'chat', { messages: [{ role: 'user', content: [{ type: 'text', text: ask }, { type: 'image_url', image_url: { url } }] }] }],
    [decodeResponsesRequest, 'responses', { input: [{ role: 'user', content: [{ type: 'input_text', text: ask }, { type: 'input_image', image_url: url }] }] }],
    [decodeMessagesRequest, 'messages', { max_tokens: 9, messages: [{ role: 'user', content: [{ type: 'text', text: ask }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] }] }],
    [decodeGeminiRequest, 'gemini', { model: undefined, contents: [{ role: 'user', parts: [{ text: ask }, { inlineData: { mimeType: 'image/png', data } }] }] }],
  ]
  for (const [decode, wire, body] of cases) {
    const ctx = wire === 'gemini' ? { pathModel: model } : {}, messages = sent(b => decode(b, ctx), wire, body)
    assert.equal(messages.length, 1, wire)
    assert.ok(messages[0].content.startsWith(ask), wire)
    assert.match(messages[0].content, noImage, wire)
    assert.ok(!messages[0].content.includes(data), wire)
  }
})

test('a picture or a PDF that Claude Code reads with a tool does not end the conversation', () => {
  const file = (id, name) => ({ type: 'tool_use', id, name, input: { file_path: name } })
  const back = (tool_use_id, ...content) => ({ type: 'tool_result', tool_use_id, content })
  const messages = sent(decodeMessagesRequest, 'messages', { max_tokens: 9, messages: [
    { role: 'user', content: 'look' }, { role: 'assistant', content: [file('a', 'x.png'), file('b', 'y.pdf')] },
    { role: 'user', content: [back('a', { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }),
      back('b', { type: 'text', text: 'PDF file read: y.pdf' }, { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } })] },
    { role: 'assistant', content: 'ok' }, { role: 'user', content: [{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'plain words' }, title: 'notes.txt' }, { type: 'text', text: 'go on' }] },
  ] })
  assert.deepEqual(messages.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'assistant', 'user'])
  assert.match(messages[2].content, noImage)
  assert.ok(messages[3].content.startsWith('PDF file read: y.pdf'))
  assert.match(messages[3].content, noFile)
  assert.match(messages[5].content, /plain words[^]*go on/)
})

test('a message that another Codex thread sends with a picture reaches the model', () => {
  const messages = sent(decodeResponsesRequest, 'responses', { input: [{ role: 'user', content: 'hi' },
    { type: 'function_call_output', name: 'thread_message', output: [{ type: 'input_text', text: 'see this' }, { type: 'input_image', image_url: url }] }] })
  assert.match(messages.at(-1).content, /^<external_thread_message>see this[^]*takes no images[^]*<\/external_thread_message>$/)
})

test('Gemini CLI puts the picture between the answers of its tools', () => {
  const answer = (id, name) => ({ functionResponse: { id, name, response: { output: name } } })
  const messages = sent(b => decodeGeminiRequest(b, { pathModel: model }), 'gemini', { model: undefined, contents: [
    { role: 'user', parts: [{ text: 'look' }] },
    { role: 'model', parts: ['a', 'b'].map(id => ({ functionCall: { id, name: 'read_file', args: {} } })) },
    { role: 'user', parts: [answer('a', 'read_file'), { inlineData: { mimeType: 'image/png', data } }, answer('b', 'read_file')] },
    { role: 'user', parts: [{ inlineData: { mimeType: 'application/pdf', data } }, { text: 'go on' }] },
  ] })
  assert.deepEqual(flat(messages).slice(0, 4).map(([role]) => role), ['user', 'assistant', 'tool', 'tool'])
  assert.match(messages[4].content, noImage)
  assert.match(messages.at(-1).content, /PDFs and binary attachments are not sent directly[^]*go on/)
  assert.doesNotMatch(messages.at(-1).content, /reads text only/i)
})

const start = (id, windows) => { const { guide } = renderHarnessPlan(id, { port: 18432, model, shell: 'sh', tokenEnvVar: 'SMART_FLASH_X_TOKEN', contextWindow: 128000 }); return panelLaunch(id, guide, model, 'SMART_FLASH_X_TOKEN', windows).script }
test('Claude Code runs every sub-agent and helper on the model it is connected to', () => {
  for (const windows of [false, true]) {
    const script = start('claude-code', windows), has = (name, value) => assert.ok(script.includes(windows ? `set "${name}=${value}"` : `export ${name}='${value}'`), name)
    for (const name of ['ANTHROPIC_DEFAULT_FABLE_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_AUTO_MODE_MODEL']) has(name, model)
    // Otherwise a model named in the user's own agent file wins.
    has('CLAUDE_CODE_SUBAGENT_MODEL_FORCE', '1')
    for (const name of ['CLAUDE_CODE_WEB_SEARCH_MODEL', 'ANTHROPIC_DEFAULT_MODEL']) assert.ok(script.includes(windows ? `set "${name}="` : 'unset ' + name), name)
  }
})

test('Gemini CLI shortens a chat, reads pages and runs its own sub-agents on our model, but does not pass another one off as it', async t => {
  let harness = 'gemini-cli'
  const listModels = () => [{ id: model, capabilities: { wires: ['gemini'], toolWires: ['gemini'] } }]
  const { calls, send, token } = await launch(t, echo, createFullGatewayOptions({ ...createFullGatewayOptions().codecs, gemini }, { listModels, harnessFor: () => harness }))
  const ask = async (name, verb, more) => {
    const res = await send(`/v1beta/models/${name}:${verb}`, { contents: [{ role: 'user', parts: [{ text: 'hello' }] }], ...more }, { authorization: null, 'x-goog-api-key': token })
    await res.text()
    return res.status
  }
  const tool = name => ({ tools: [{ functionDeclarations: [{ name, parametersJsonSchema: { type: 'object' } }] }] })
  const thinks = { generationConfig: { temperature: 0, thinkingConfig: { thinkingLevel: 'HIGH' } } }
  assert.equal(await ask('gemini-3-pro-preview', 'generateContent', thinks), 200)
  assert.equal(await ask('gemini-3-flash-preview', 'streamGenerateContent?alt=sse', { ...tool('complete_task'), ...thinks }), 200)
  assert.deepEqual(calls.map(turn => turn.model), [model, model])
  assert.equal(await ask('gemini-3-pro-preview', 'streamGenerateContent?alt=sse', tool('read_file')), 403)
  assert.equal(await ask('other-model', 'generateContent'), 403)
  harness = 'another-tool'
  assert.equal(await ask('gemini-3-pro-preview', 'generateContent'), 403)
  assert.equal(calls.length, 2)
})

test('a web search says why it cannot work and what to do instead', async t => {
  let lang = 'zh'
  const f = await ownerFixture({ locale: () => lang })
  t.after(() => f.close())
  const say = async (id, wire, path, body) => {
    const { token } = await f.issue(id, wire), res = await f.post(token, body, path), { error } = await res.json()
    return [res.status, error.message]
  }
  const search = { max_tokens: 9, tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 8 }], messages: [{ role: 'user', content: 'Perform a web search' }] }
  const google = { model: undefined, messages: undefined, contents: [{ role: 'user', parts: [{ text: 'weather' }] }], tools: [{ googleSearch: {} }] }
  for (const ask of [() => say('claude-code', 'anthropic-messages', '/v1/messages', search),
    () => say('gemini-cli', 'gemini-generate', `/v1beta/models/${model}:generateContent`, google)]) {
    lang = 'zh'
    assert.deepEqual(await ask(), [400, 'Smart Flash：套餐不带联网搜索，不用重试。可以直接打开网址，或接一个能搜索的 MCP 服务。'])
    lang = 'en'
    assert.match((await ask())[1], /^Smart Flash: these plans have no web search\./)
  }
  // Any other tool that only its own service can run keeps the plain code.
  const [status, message] = await say('claude-code', 'anthropic-messages', '/v1/messages', { ...search, tools: [{ type: 'code_execution_20250522', name: 'code_execution' }] })
  assert.equal(status, 400)
  assert.doesNotMatch(message, /search/)
  assert.equal(f.sent.length, 0)
})

test('Responses keeps file and image notices with their parallel tool calls, ahead of a pending goal', () => {
  const call = call_id => ({ type: 'function_call', name: 'read', call_id, arguments: '{}' })
  const reply = (call_id, part) => ({ type: 'function_call_output', call_id, output: [
    { type: 'input_text', text: 'before' }, part, { type: 'input_text', text: 'after' },
  ] })
  const messages = sent(decodeResponsesRequest, 'responses', { input: [
    { role: 'user', content: 'look' }, call('a'), call('b'),
    reply('b', { type: 'input_image', image_url: url }),
    { type: 'function_call_output', name: 'goal', output: 'finish' },
    reply('a', { type: 'input_file', filename: 'x.pdf', file_data: data }),
    { role: 'user', content: 'next' },
  ] })
  assert.deepEqual(messages.map(m => m.tool_call_id ?? m.role), ['user', 'assistant', 'b', 'a', 'user', 'user'])
  assert.match(messages[2].content, /^before[^]*takes no images[^]*after$/)
  assert.match(messages[3].content, /^before[^]*PDFs and binary attachments are not sent directly[^]*after$/)
  assert.doesNotMatch(messages[3].content, /reads text only/i)
  assert.equal(messages[4].content, '<external_goal>finish</external_goal>')
  assert.equal(messages[5].content, 'next')
  assert.ok(!JSON.stringify(messages).includes(data))
})

test('Messages keeps images referenced by file ID and images inside a text document in position as notes', () => {
  const image = { type: 'image', source: { type: 'file', file_id: 'file_1' } }
  const text = text => ({ type: 'text', text })
  const doc = { type: 'document', source: { type: 'content', content: [text('first'), image, text('last')] } }
  const messages = sent(decodeMessagesRequest, 'messages', { max_tokens: 9, messages: [
    { role: 'user', content: [image, doc] },
  ] })
  assert.match(messages[0].content, /only the service that stored it[^]*first[^]*only the service that stored it[^]*last/)
})

test('Chat keeps parallel file and image results with the correct call IDs', () => {
  const tool_calls = ['a', 'b'].map(id => ({ id, type: 'function', function: { name: 'read', arguments: '{}' } }))
  const messages = sent(decodeChatRequest, 'chat', { messages: [
    { role: 'assistant', tool_calls },
    { role: 'tool', tool_call_id: 'b', content: [{ type: 'image_url', image_url: { url } }] },
    { role: 'tool', tool_call_id: 'a', content: [{ type: 'file', file: { filename: 'x.pdf', file_data: data } }] },
    { role: 'user', content: 'continue' },
  ] })
  assert.deepEqual(messages.map(m => m.tool_call_id ?? m.role), ['assistant', 'b', 'a', 'user'])
  assert.match(messages[1].content, noImage)
  assert.match(messages[2].content, noFile)
})

test('Gemini keeps images and text after all parallel results even across two messages', () => {
  const answer = id => ({ functionResponse: { id, name: 'read', response: { output: id } } })
  const messages = sent(b => decodeGeminiRequest(b, { pathModel: model }), 'gemini', { model: undefined, contents: [
    { role: 'model', parts: ['a', 'b'].map(id => ({ functionCall: { id, name: 'read', args: {} } })) },
    { role: 'user', parts: [answer('b'), { inlineData: { mimeType: 'image/png', data } }] },
    { role: 'user', parts: [answer('a'), { text: 'next' }] },
  ] })
  assert.deepEqual(messages.map(m => m.tool_call_id ?? m.role), ['assistant', 'b', 'a', 'user', 'user'])
  assert.match(messages[3].content, noImage)
  assert.equal(messages[4].content, 'next')
})

test('Messages holds an image beside one tool result until both results have arrived', () => {
  const result = tool_use_id => ({ type: 'tool_result', tool_use_id, content: tool_use_id })
  const messages = sent(decodeMessagesRequest, 'messages', { max_tokens: 9, messages: [
    { role: 'user', content: 'look' },
    { role: 'assistant', content: ['a', 'b'].map(id => ({ type: 'tool_use', name: 'read', id, input: {} })) },
    { role: 'user', content: [result('b'), { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] },
    { role: 'user', content: [result('a'), { type: 'text', text: 'next' }] },
  ] })
  assert.deepEqual(messages.map(m => m.tool_call_id ?? m.role), ['user', 'assistant', 'b', 'a', 'user', 'user'])
  assert.match(messages[4].content, noImage)
  assert.equal(messages[5].content, 'next')
})

test('Gemini CLI can have the answer of a tool counted by itself, as it does after reading a picture', async t => {
  const { calls, send, token } = await launch(t, echo, createFullGatewayOptions({ ...createFullGatewayOptions().codecs, gemini }, {
    listModels: () => [{ id: model, capabilities: { wires: ['gemini'], toolWires: ['gemini'] } }], harnessFor: () => 'gemini-cli' }))
  const contents = [{ role: 'user', parts: [{ functionResponse: { id: 'a', name: 'read_file', response: { output: 'Binary content provided.' } } }, { inlineData: { mimeType: 'image/png', data } }] }]
  const ask = async verb => { const res = await send(`/v1beta/models/${model}:${verb}`, { contents }, { authorization: null, 'x-goog-api-key': token }); return [res.status, await res.json()] }
  const [status, { totalTokens }] = await ask('countTokens')
  assert.equal(status, 200)
  assert.ok(totalTokens > 0)
  // A chat with an answer that nothing asked for is still refused.
  assert.equal((await ask('generateContent'))[0], 400)
  assert.equal(calls.length, 0)
})

test('Codex is not offered an effort for a sub-agent, because it would refuse every one', () => {
  const parameters = { type: 'object', properties: { message: { type: 'string' }, reasoning_effort: { type: 'string' } }, additionalProperties: false }
  const group = name => ({ type: 'namespace', name, tools: ['spawn_agent', 'wait_agent'].map(name => ({ type: 'function', name, parameters })) })
  const { tools } = decodeResponsesRequest({ model, input: 'hi', tools: [group('multi_agent_v1'), group('mcp__mine')] })
  assert.deepEqual(tools.map(tool => [tool.name, Object.keys(tool.parameters.properties).length]),
    [['multi_agent_v1__spawn_agent', 1], ['multi_agent_v1__wait_agent', 2], ['mcp__mine__spawn_agent', 2], ['mcp__mine__wait_agent', 2]])
  assert.deepEqual(tools[0].parameters, { type: 'object', properties: { message: { type: 'string' } }, additionalProperties: false })
})
