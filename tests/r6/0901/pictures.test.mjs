// Flash 1214 takes pictures (checked on the real Go plan), so a connected tool can show it one: in a message or as the answer of a tool.
import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeChatRequest } from '../../../subscription/harness/openai-chat.mjs'
import { decodeGeminiRequest } from '../../../subscription/harness/gemini-generate.mjs'
import { decodeMessagesRequest } from '../../../subscription/harness/anthropic-messages.mjs'
import { decodeResponsesRequest } from '../../../subscription/harness/openai-responses.mjs'
import { toChatRequest } from '../../../subscription/gateway-request.ts'
import { done, frame, ownerFixture } from '../0617/owner/fixture.ts'

const model = 'deepseek-v4.1-flash-1214', A = 'iVBORw0KGgoA', B = 'iVBORw0KGgoB', png = data => 'data:image/png;base64,' + data
const shown = data => ({ type: 'image_url', image_url: { url: png(data) } }), text = text => ({ type: 'text', text })
const claude = data => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }), google = data => ({ inlineData: { mimeType: 'image/png', data } })
const sent = (decode, wire, body, sees = true) => toChatRequest({ ...decode({ model, ...body }), model, wire }, { target: { model }, sees }).messages
const gem = body => decodeGeminiRequest({ ...body, model: undefined }, { pathModel: model })
const label = text('Attached image(s) from tool result:'), seeAbove = '\n(see attached image)\n', blind = /takes no images/

test('a picture in a message goes on as it is, at its place, in every protocol', () => {
  const cases = [
    [decodeChatRequest, 'chat', { messages: [{ role: 'user', content: [text('one'), shown(A), text('two'), text('three'), shown(B)] }] }],
    [decodeResponsesRequest, 'responses', { input: [{ role: 'user', content: [{ type: 'input_text', text: 'one' }, { type: 'input_image', image_url: png(A) }, { type: 'input_text', text: 'two' }, { type: 'input_text', text: 'three' }, { type: 'input_image', image_url: png(B) }] }] }],
    [decodeMessagesRequest, 'messages', { max_tokens: 9, messages: [{ role: 'user', content: [text('one'), claude(A), text('two'), text('three'), claude(B)] }] }],
    [gem, 'gemini', { contents: [{ role: 'user', parts: [{ text: 'one' }, google(A), { text: 'two' }, { text: 'three' }, google(B)] }] }],
  ]
  for (const [decode, wire, body] of cases) {
    assert.deepEqual(sent(decode, wire, body), [{ role: 'user', content: [text('one'), shown(A), text('twothree'), shown(B)] }], wire)
    const [{ content }] = sent(decode, wire, body, false)
    assert.match(content, /^one[^]*takes no images[^]*twothree[^]*takes no images[^]*$/, wire)
  }
  // Words alone stay one string, so that nothing changes for a chat without pictures.
  assert.deepEqual(sent(decodeChatRequest, 'chat', { messages: [{ role: 'user', content: [text('one'), text('two')] }] }), [{ role: 'user', content: 'onetwo' }])
  const web = { type: 'image_url', image_url: { url: 'https://example.com/a.png', detail: 'high' } }
  assert.deepEqual(sent(decodeChatRequest, 'chat', { messages: [{ role: 'user', content: [web] }] })[0].content, [web])
  // A file ID belongs to another service.
  assert.match(sent(decodeResponsesRequest, 'responses', { input: [{ role: 'user', content: [{ type: 'input_image', file_id: 'file-1' }] }] })[0].content, /only the service that stored it/)
})

test('the pictures of tools follow right after all answers, as DSH sends its own, in every protocol', () => {
  const ids = ['a', 'b'], call = id => ({ id, type: 'function', function: { name: 'read', arguments: '{}' } })
  const cases = [
    [decodeChatRequest, 'chat', { messages: [{ role: 'user', content: 'look' }, { role: 'assistant', tool_calls: ids.map(call) },
      { role: 'tool', tool_call_id: 'a', content: [text('before'), shown(A), text('after')] }, { role: 'tool', tool_call_id: 'b', content: [shown(B)] }, { role: 'user', content: 'next' }] }],
    [decodeResponsesRequest, 'responses', { input: [{ role: 'user', content: 'look' }, ...ids.map(call_id => ({ type: 'function_call', name: 'read', call_id, arguments: '{}' })),
      { type: 'function_call_output', call_id: 'a', output: [{ type: 'input_text', text: 'before' }, { type: 'input_image', image_url: png(A) }, { type: 'input_text', text: 'after' }] },
      { type: 'function_call_output', call_id: 'b', output: [{ type: 'input_image', image_url: png(B) }] }, { role: 'user', content: 'next' }] }],
    [decodeMessagesRequest, 'messages', { max_tokens: 9, messages: [{ role: 'user', content: 'look' }, { role: 'assistant', content: ids.map(id => ({ type: 'tool_use', name: 'read', id, input: {} })) },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: [text('before'), claude(A), text('after')] }, { type: 'tool_result', tool_use_id: 'b', content: [claude(B)] }] }, { role: 'user', content: 'next' }] }],
  ]
  for (const [decode, wire, body] of cases) {
    const messages = sent(decode, wire, body)
    assert.deepEqual(messages.slice(2), [{ role: 'tool', tool_call_id: 'a', content: 'before' + seeAbove + 'after' }, { role: 'tool', tool_call_id: 'b', content: seeAbove },
      { role: 'user', content: [label, shown(A), shown(B)] }, { role: 'user', content: 'next' }], wire)
    const none = sent(decode, wire, body, false)
    assert.deepEqual(none.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'user'], wire)
    assert.match(none[2].content, /^before[^]*takes no images[^]*after$/, wire)
  }
  const answer = id => ({ functionResponse: { id, name: 'read', response: { output: id } } })
  const messages = sent(gem, 'gemini', { contents: [{ role: 'user', parts: [{ text: 'look' }] }, { role: 'model', parts: ids.map(id => ({ functionCall: { id, name: 'read', args: {} } })) },
    { role: 'user', parts: [answer('a'), google(A), answer('b'), google(B)] }] })
  assert.deepEqual(messages.slice(2).map(m => m.role), ['tool', 'tool', 'user'])
  assert.deepEqual(messages.at(-1).content, [shown(A), shown(B)])
})

test('a PDF stays a sentence, pictures inside a document or from another Codex thread go on', () => {
  const pdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: A } }
  const [{ content }] = sent(decodeMessagesRequest, 'messages', { max_tokens: 9, messages: [{ role: 'user', content: [pdf, { type: 'document', title: 'notes', source: { type: 'content', content: [text('first'), claude(B), text('last')] } }] }] })
  assert.equal(content.length, 3)
  assert.match(content[0].text, /PDFs and binary attachments are not sent directly[^]*notes\nfirst$/)
  assert.doesNotMatch(content[0].text, /reads text only/i)
  assert.deepEqual(content.slice(1), [shown(B), text('last\n')])
  const note = sent(decodeResponsesRequest, 'responses', { input: [{ role: 'user', content: 'hi' },
    { type: 'function_call_output', name: 'thread_message', output: [{ type: 'input_text', text: 'see this' }, { type: 'input_image', image_url: png(A) }] }] }).at(-1)
  assert.deepEqual(note.content, [text('<external_thread_message>see this'), shown(A), text('</external_thread_message>')])
})

const picture = (...data) => ({ messages: [{ role: 'user', content: [text('look'), ...data.map(shown)] }] })
const images = request => JSON.stringify(request.messages).match(/iVBORw0KGgo\w/g) ?? []
async function gateway(t, { sees = ['nanoPlan'], refuse = () => undefined, ...more } = {}) {
  const seen = [], set = new Set(sees)
  const f = await ownerFixture({ sees: set, ...more, async *transport(request, row, admit) {
    if (!admit()) throw Object.assign(Error('denied'), { status: 503 })
    seen.push({ id: row.ep.id, images: images(request), text: JSON.stringify(request.messages) })
    const status = refuse(request, row)
    if (status) throw Object.assign(Error('UPSTREAM_REFUSED'), { refused: true, status: 400, code: status === 413 ? 'CONTEXT_TOO_LONG' : 'UNSUPPORTED_PARAMETER', ...(status === 413 && { bytes: true }) })
    yield Buffer.from(frame({ content: 'fine' }) + done)
  } })
  t.after(() => f.close())
  const { token } = await f.issue('cline', 'openai-chat')
  const ask = async (body, headers = {}) => {
    const res = await fetch(f.baseUrl + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'question' }], ...body }),
    })
    return [res.status, await res.json()]
  }
  return { ...f, set, seen, token, ask }
}

test('pictures go to an account whose model takes them, others get a true sentence', async t => {
  const g = await gateway(t, { sibling: true, sees: ['nanoPlan2'] })
  for (let i = 0; i < 3; i++) assert.equal((await g.ask(picture(A)))[0], 200)
  assert.deepEqual(g.seen.map(s => [s.id, s.images]), Array(3).fill(['nanoPlan2', [A]]))
  g.set.clear()
  assert.equal((await g.ask(picture(A)))[0], 200)
  assert.deepEqual(g.seen.at(-1).images, [])
  assert.match(g.seen.at(-1).text, blind)
})

test('one refused picture does not end the chat: it is left out, the same way from then on', async t => {
  const g = await gateway(t, { refuse: request => images(request).includes(B) && 400 }), ses = { 'x-smart-flash-session': 'chat-1' }
  assert.equal((await g.ask(picture(A), ses))[0], 200)
  assert.equal((await g.ask(picture(A, B), ses))[0], 200)
  assert.deepEqual(g.seen.map(s => s.images), [[A], [A, B], [A]])
  assert.match(g.seen[2].text, /the provider refused it/)
  const sessions = { ...picture(A, B), messages: [...picture(A, B).messages, { role: 'assistant', content: 'fine' }, { role: 'user', content: 'go on' }] }
  assert.equal((await g.ask(sessions, ses))[0], 200)
  assert.equal(g.seen.length, 4)
  assert.ok(g.seen[3].text.startsWith(g.seen[2].text.slice(0, -1)))
})

test('a request too big for the provider loses its old pictures first', async t => {
  const g = await gateway(t, { refuse: request => images(request).length > 1 && 413 })
  await g.ask(picture(A))
  assert.equal((await g.ask(picture(A, B)))[0], 200)
  assert.deepEqual(g.seen.map(s => s.images), [[A], [A, B], [B]])
})

test('a refusal that has nothing to do with pictures still reaches the tool, and blames none of them', async t => {
  let bad = true
  const g = await gateway(t, { refuse: () => bad && 400 })
  assert.equal((await g.ask({}))[0], 400)
  assert.equal(g.seen.length, 1)
  assert.equal((await g.ask(picture(A)))[0], 400)
  assert.deepEqual(g.seen.slice(1).map(s => s.images), [[A], []])
  bad = false
  await g.ask(picture(A))
  assert.deepEqual(g.seen.at(-1).images, [A])
})

test('the size of a picture is not counted as text, and a request over the limit is told why', async t => {
  let lang = 'zh'
  const g = await gateway(t, { locale: () => lang }), { token } = await g.issue('claude-code', 'anthropic-messages'), big = 'A'.repeat(3_000_000)
  const count = async content => (await (await g.post(token, { messages: [{ role: 'user', content }] }, '/v1/messages/count_tokens')).json()).input_tokens
  const [without, one] = [await count([text('look')]), await count([text('look'), claude(big)])]
  assert.ok(one - without > 200 && one - without < 2000, String(one - without))
  const head = { authorization: 'Bearer ' + g.token, 'content-type': 'application/json' }, huge = JSON.stringify(picture('A'.repeat(65 * 1024 * 1024)))
  for (const [l, words] of [['zh', '64 MB，多半是图片太多'], ['en', 'over 64 MB, mostly pictures']]) {
    lang = l
    const res = await fetch(g.baseUrl + '/v1/chat/completions', { method: 'POST', headers: head, body: huge })
    assert.equal(res.status, 413)
    assert.ok((await res.json()).error.message.includes(words))
  }
  assert.equal(g.seen.length, 0)
})

test('the model list and the settings of tools say whether pictures work, also when DSH learns it late', async t => {
  const set = new Set(), asked = []
  const g = await gateway(t, { sees: [], readSight: (model, signal) => { asked.push(model); return Promise.resolve() } })
  const list = async () => (await (await fetch(g.baseUrl + '/v1/models', { headers: { authorization: 'Bearer ' + g.token } })).json()).data[0].input_modalities
  const status = async () => (await g.command({ kind: 'gatewayStatus' })).models[0].images
  assert.deepEqual([await list(), await status()], [['text'], false])
  g.set.add('nanoPlan')
  assert.deepEqual([await list(), await status()], [['text', 'image'], true])
  assert.ok(asked.length > 0 && asked.every(model => model === undefined))
  assert.equal(set.size, 0)
})
