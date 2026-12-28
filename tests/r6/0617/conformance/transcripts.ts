import assert from 'node:assert/strict'
import { getHarness, renderHarnessPlan, type HarnessId } from '../../../../subscription/harness/templates/index.mjs'
import type { Event, Wire } from '../../../../subscription/harness/harness-port.js'

export const model = 'deepseek-v4.1-flash-1214'
export const user = { role: 'user', content: 'Read the branch' }
export const fn = { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
export const chatTool = { type: 'function', function: fn }
export const messageTool = { name: fn.name, input_schema: fn.parameters }
export const geminiPath = '/v1beta/models/' + model
const paths = {
  chat: '/v1/chat/completions', responses: '/v1/responses', messages: '/v1/messages',
  gemini: geminiPath + ':generateContent',
}

export type ClientOptions = { bearer?: boolean, opencodeVersion?: 1 | 2 }
export function client(id: HarnessId, wire: Wire, port: number, token: string, options: ClientOptions = {}) {
  const { opencodeVersion, bearer } = options
  const row = getHarness(id)
  assert.equal(row.id, id)
  assert.ok(row.wires.includes(wire))
  const { guide } = renderHarnessPlan(id, { port, wire, model, opencodeVersion })
  assert.equal(guide.clientId, id)
  assert.equal(guide.wire, wire)
  assert.ok(guide.text.includes(model) && guide.text.includes('SMART_FLASH_TOKEN'))
  assert.ok(!guide.text.includes(token))
  const origin = 'http://127.0.0.1:' + port
  const urls = guide.snippet.match(/http:\/\/127\.0\.0\.1:\d+(?:\/[\w./:-]+)?/g)
  const versioned = wire === 'chat' || wire === 'responses' || id === 'kilo-code' || id === 'opencode'
  const expected = id === 'copilot-byok' ? [origin + paths.chat] : [origin + (versioned ? '/v1' : '')]
  if (id === 'codecompanion-nvim' && wire === 'messages') expected.push(origin + paths.messages)
  assert.ok(urls)
  assert.deepEqual(urls, expected)
  const endpoint = id === 'copilot-byok' || urls.length === 2 ? urls.at(-1)!
    : urls[0] + (versioned ? paths[wire].slice(3) : paths[wire])
  assert.equal(endpoint, origin + paths[wire])
  const headers: Record<string, string> = {}
  if (wire === 'gemini') headers['x-goog-api-key'] = token
  else if (wire === 'messages' && !bearer) headers['x-api-key'] = token
  else headers.authorization = 'Bearer ' + token
  if (wire === 'messages') headers['anthropic-version'] = '2023-06-01'
  if (wire === 'messages' && id === 'oh-my-pi') headers['anthropic-beta'] = 'interleaved-thinking-2025-05-14'
  function post(input: object, path?: string, extra?: Record<string, string>) {
    return fetch(path ? origin + path : endpoint, {
      method: 'POST', signal: AbortSignal.timeout(10000), redirect: 'error', headers: { 'content-type': 'application/json', ...headers, ...extra },
      body: JSON.stringify(wire === 'gemini' ? input : { model, ...input }),
    })
  }
  function get(path = '/v1/models') {
    return fetch(origin + path, { headers, redirect: 'error' })
  }
  return { post, get, guide, endpoint, headers }
}

export async function json(res: Response, status = 200) {
  assert.equal(res.status, status)
  assert.match(res.headers.get('content-type') ?? '', /^application\/json\b/)
  return JSON.parse(await res.text())
}

export function textReply(text = 'main'): Event[] {
  return [
    { kind: 'usage', usage: { input: 8, cacheRead: 2 } },
    { kind: 'open', index: 0, block: { kind: 'text', value: text } },
    { kind: 'close', index: 0 },
    { kind: 'usage', usage: { output: 3 } },
    { kind: 'finish', reason: 'stop' },
  ]
}

export function toolReply(parallel = false): Event[] {
  const first: Event[] = [
    { kind: 'open', index: 3, block: { kind: 'call', id: 'call_a', name: 'read', value: {} } },
    { kind: 'delta', index: 3, field: 'args', data: '{"path":' },
  ]
  if (parallel) first.push(
    { kind: 'open', index: 7, block: { kind: 'call', id: 'call_b', name: 'read', value: {} } },
    { kind: 'delta', index: 7, field: 'args', data: '{"pa' },
    { kind: 'delta', index: 7, field: 'args', data: 'th":"b"}' },
    { kind: 'close', index: 7 },
  )
  return [
    ...first,
    { kind: 'delta', index: 3, field: 'args', data: '"a"}' },
    { kind: 'close', index: 3 },
    { kind: 'usage', usage: { input: 8, cacheRead: 2, output: 3 } },
    { kind: 'finish', reason: 'tool' },
  ]
}

export const prompt = {
  chat: { messages: [user] },
  responses: { input: user.content },
  messages: { messages: [user], max_tokens: 256 },
  gemini: { contents: [{ role: 'user', parts: [{ text: user.content }] }] },
}

// Independently enumerated protocol obligations, shared with the live owner sweep.
export const pairs = [
  ['hermes', 'chat'], ['pi', 'chat'], ['pi', 'messages'], ['oh-my-pi', 'chat'], ['oh-my-pi', 'messages'],
  ['claude-code', 'messages'], ['codex-cli', 'responses'], ['gemini-cli', 'gemini'],
  ['opencode', 'chat'], ['opencode', 'responses'], ['opencode', 'messages'], ['kimi-cli', 'chat'],
  ['cline', 'chat'], ['roo-code', 'chat'], ['roo-code', 'messages'],
  ['kilo-code', 'chat'], ['kilo-code', 'messages'], ['openclaw', 'chat'], ['nanobot', 'chat'],
  ['zeroclaw', 'chat'], ['continue', 'chat'], ['copilot-byok', 'chat'],
  ['avante-nvim', 'chat'], ['avante-nvim', 'messages'], ['codecompanion-nvim', 'chat'], ['codecompanion-nvim', 'messages'],
] as const satisfies readonly (readonly [HarnessId, Wire])[]

export const ownerWires = {
  chat: 'openai-chat', responses: 'openai-responses', messages: 'anthropic-messages', gemini: 'gemini-generate',
} as const

// Raw provider input for the real owner. No production encoder is involved.
export function chatChunk(delta: object, finish_reason: string | null = null) {
  const item = { id: 'chatcmpl_test', object: 'chat.completion.chunk', model, created: 1,
    choices: [{ index: 0, delta, finish_reason }] }
  return Buffer.from('data: ' + JSON.stringify(item) + '\r\n\r\n')
}
export const upstreamDone = Buffer.from('data: [DONE]\r\n\r\n')

export function* upstreamText() {
  yield chatChunk({ role: 'assistant', content: 'main' })
  yield chatChunk({}, 'stop')
  yield Buffer.from('data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}}\r\n\r\n')
  yield upstreamDone
}
