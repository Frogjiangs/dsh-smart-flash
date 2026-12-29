import { afterTest } from './after-test.mjs'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { createGateway } from '../../../../subscription/harness/gateway-server.mjs'
import { decodeText } from '../../../../subscription/harness/text-codecs.mjs'

export const model = 'flash-1214'
export const delta = { kind: 'delta', index: 0, field: 'text', data: 'hi🌍' }

export async function* echo() {
  yield { kind: 'start', id: 'answer' }
  yield { kind: 'open', index: 0, block: { kind: 'text', value: '' } }
  yield delta
  yield { kind: 'close', index: 0 }
  yield { kind: 'usage', usage: { input: 2, output: 1 } }
  yield { kind: 'finish', reason: 'stop' }
}

export async function launch(t, run = echo, options = {}) {
  const calls = [], scopes = []
  const engine = { close() { assert.fail('shared engine must stay open') }, run(turn, signal) {
    calls.push(turn)
    return run(turn, signal)
  } }
  const gateway = await createGateway(engine, { listModels(scope) {
    scopes.push(scope)
    return scope === 'alpha' ? [{ id: model, account: 'private', policy: { messages: { allowedBetas: ['example'] } } }] : ['other']
  }, ...options })
  afterTest(t, () => gateway.close())
  const token = gateway.issueToken('alpha')
  const authorization = 'Bearer ' + token
  function withAuth(headers) {
    const values = { authorization, ...headers }
    if (values.authorization === null) delete values.authorization
    return values
  }
  function send(path, body, headers, signal) {
    return fetch(gateway.baseUrl + path, { method: body === undefined ? 'GET' : 'POST',
      headers: withAuth({ 'content-type': 'application/json', ...headers }),
      body: JSON.stringify(body), signal })
  }
  function raw(path, headers, body, method = 'POST') {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: gateway.port, path, method, agent: false,
        headers: withAuth(headers) }, res => {
        let data = ''
        res.setEncoding('utf8').on('data', chunk => { data += chunk })
        res.on('end', () => resolve({ status: res.statusCode, data }))
        res.on('error', reject)
      })
      req.on('error', reject)
      req.on('continue', () => reject(new Error('Unauthorized upload was accepted')))
      req.setTimeout(20_000, () => req.destroy(new Error('Request timed out')))
      if (body === undefined) req.flushHeaders()
      else req.end(body)
    })
  }
  return { gateway, calls, scopes, token, send, raw }
}

// Keep the mock independent of the production codec workspace. Only the lookup call is supported.
function codec(wire, name) {
  return {
    ['decode' + name + 'Request'](body, context) {
      const { tools, ...input } = body
      assert.equal(input.metadata, undefined)
      assert.equal(context.session.scope, 'alpha')
      assert.deepEqual(context.headers, wire === 'messages' ?
        { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'example' } : {})
      const turn = decodeText(wire, input, context)
      return { ...turn, tools }
    },
    ['create' + name + 'StreamEncoder']({ model }) {
      let call, finalResponse = null
      return {
        push(event) {
          if (event.kind === 'open') call = event.block
          if (event.kind !== 'finish') return []
          assert.equal(event.reason, 'tool')
          const { id, name, value } = call
          const args = JSON.stringify(value)
          if (wire === 'messages') {
            finalResponse = { model, content: [{ type: 'tool_use', id, name, input: value }] }
          } else if (wire === 'responses') {
            finalResponse = { model, output: [{ type: 'function_call', call_id: id, name, arguments: args }] }
          } else {
            const tool_calls = [{ id, type: 'function', function: { name, arguments: args } }]
            finalResponse = { model, choices: [{ message: { tool_calls } }] }
          }
          return ['data: ' + JSON.stringify(finalResponse) + '\n\n']
        },
        get finished() { return finalResponse !== null },
        get finalResponse() { return finalResponse },
      }
    },
  }
}

/** @type {import('../../../../subscription/harness/gateway-codecs.mjs').FullGatewayCodecs} */
export const toolCodecs = {
  chat: codec('chat', 'Chat'), responses: codec('responses', 'Responses'), messages: codec('messages', 'Messages'),
}

export async function* lookup(turn) {
  const tool = turn.tools[0]
  assert.equal((tool.function ?? tool).name, 'lookup')
  yield { kind: 'start', id: 'answer' }
  yield { kind: 'open', index: 0, block: { kind: 'call', name: 'lookup', id: 'id', value: { city: 'NYC' } } }
  yield { kind: 'close', index: 0 }
  yield { kind: 'finish', reason: 'tool' }
}
