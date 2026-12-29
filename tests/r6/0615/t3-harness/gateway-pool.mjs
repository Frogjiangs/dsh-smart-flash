import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { stopwatch } from '../../stopwatch.ts'
import {
  createBridgeV1Facade, createFullGatewayOptions, createGateway, createPoolStore, createSseParser,
  decodeChatRequest, decodeMessagesRequest, decodeResponsesRequest,
} from '../../../../subscription/harness/index.mjs'

const model = 'flash-1214'
const messages = [{ role: 'user', content: 'Lookup please' }]
const fn = { name: 'lookup', parameters: { type: 'object' } }
const inputs = [
  ['chat', '/v1/chat/completions', { messages, tools: [{ type: 'function', function: fn }],
    stream_options: { include_usage: true } }],
  ['responses', '/v1/responses', { input: 'Lookup please', tools: [{ type: 'function', ...fn }] }],
  ['messages', '/v1/messages', { messages, max_tokens: 64, tools: [{ name: fn.name, input_schema: fn.parameters }] }],
]

function checkJson(wire, json) {
  if (wire === 'messages') {
    assert.equal(json.stop_reason, 'tool_use')
    assert.deepEqual(json.content, [{ type: 'tool_use', id: 'tool-1', name: 'lookup', input: { city: 'Paris' } }])
    assert.deepEqual(json.usage, { input_tokens: 3, cache_read_input_tokens: 4, output_tokens: 2 })
  } else {
    const call = wire === 'chat' ? json.choices[0].message.tool_calls[0] : json.output[0]
    assert.equal(call.call_id ?? call.id, 'tool-1')
    assert.equal((call.function ?? call).name, 'lookup')
    assert.equal((call.function ?? call).arguments, '{"city":"Paris"}')
    assert.equal(json.usage.total_tokens, 9)
  }
}

async function checkStream(wire, res) {
  const parser = createSseParser(), frames = []
  for await (const bytes of res.body) frames.push(...parser.push(bytes))
  frames.push(...parser.flush())
  assert.equal(parser.hasPending, false)
  const terminal = frames.at(-1)
  const payloads = frames.filter(f => f.data !== '[DONE]').map(f => JSON.parse(f.data))
  if (wire === 'chat') {
    assert.equal(terminal.data, '[DONE]')
    assert.equal(payloads.at(-2).choices[0].finish_reason, 'tool_calls')
    assert.equal(payloads.at(-1).usage.total_tokens, 9)
  } else if (wire === 'responses') {
    assert.equal(terminal.event, 'response.completed')
    assert.deepEqual(payloads.map(p => p.sequence_number), payloads.map((_, i) => i))
    checkJson(wire, payloads.at(-1).response)
  } else {
    assert.equal(terminal.event, 'message_stop')
    assert.equal(payloads[0].message.usage.input_tokens, 3)
    assert.equal(payloads.at(-2).delta.stop_reason, 'tool_use')
    assert.equal(payloads.at(-2).usage.output_tokens, 2)
  }
  const args = payloads.map(p => p.choices?.[0]?.delta.tool_calls?.[0].function.arguments ??
    (p.type === 'response.function_call_arguments.delta' ? p.delta : p.delta?.partial_json)).join('')
  assert.equal(args, '{"city":"Paris"}')
}

// The local stand-in replaces only the model provider. All lease transitions go through the file-backed store.
function pooledEngine(pool, calls) {
  const bridge = createBridgeV1Facade({
    snapshot() {
      return { pick: 'auto', meters: {}, healthyCap: 1, subscriptionRoutes: ['shared'], officialBalanceEnabled: true }
    },
    slots: () => pool.getSnapshot(),
    view: () => { throw new Error('Unexpected legacy lookup') },
    pick: () => { throw new Error('Unexpected pick') },
    owns: () => false,
  })
  return {
    async *run(turn, signal) {
      signal.throwIfAborted()
      calls.push(turn)
      const { requestId, session, deadline } = turn
      assert.equal(session.subscriptionOnly, true)
      assert.equal(session.source, 'gateway')
      assert.equal(turn.tools[0].name, 'lookup')
      const result = pool.acquireLease({ attemptId: requestId, scope: session.scope, requestId,
        attemptNo: 1, accountId: 'shared', host: turn.wire, deadline }, Date.now())
      assert.equal(result.ok, true)
      const { leaseId, epoch } = result.lease
      try {
        assert.ok(pool.armLease(leaseId, epoch, Date.now()).ok)
        assert.ok(pool.activateLease(leaseId, epoch, Date.now()).ok)
        assert.ok(pool.heartbeatLease(leaseId, epoch, Date.now()).ok)
        const projection = bridge.project(session.id), slots = bridge.slots(session.id)
        assert.equal(projection.availableLines, 1)
        assert.equal(projection.officialBalanceServesT3, false)
        assert.equal(slots.active, 1)
        assert.equal(slots.available, 0)
        assert.ok(!('byHost' in slots))
        yield { kind: 'start', id: requestId }
        yield { kind: 'usage', usage: { input: 3, cacheRead: 4 } }
        yield { kind: 'open', index: 0, block: { kind: 'call', id: 'tool-1', name: 'lookup', value: {} } }
        yield { kind: 'delta', index: 0, field: 'args', data: '{"city":' }
        yield { kind: 'delta', index: 0, field: 'args', data: '"Paris"}' }
        yield { kind: 'close', index: 0 }
        yield { kind: 'usage', usage: { output: 2 } }
        yield { kind: 'finish', reason: 'tool' }
      } finally {
        const usage = { input: 3, cacheRead: 4, output: 2 }
        assert.ok(pool.finishLease(leaseId, epoch, Date.now(), { usage, outcome: 'ok' }).ok)
      }
    },
  }
}

export async function runGatewayPoolSmoke() {
  const dir = mkdtempSync(join(import.meta.dirname, '.gateway-pool-'))
  const path = join(dir, 'pool.sqlite')
  const calls = [], scopes = []
  let gateway, pool
  try {
    pool = createPoolStore(path)
    assert.equal(pool.bootOwner(Date.now()).epoch, 1)
    assert.ok(pool.upsertAccount('shared', { quotaRev: 1, cap: 1 }, Date.now()))
    const config = createFullGatewayOptions({ listModels(scope) {
      scopes.push(scope)
      return scope === 'cli' ? [model] : []
    } })
    assert.equal(config.codecs.chat.decodeChatRequest, decodeChatRequest)
    assert.equal(config.codecs.responses.decodeResponsesRequest, decodeResponsesRequest)
    assert.equal(config.codecs.messages.decodeMessagesRequest, decodeMessagesRequest)
    gateway = await createGateway(pooledEngine(pool, calls), config)
    assert.equal(gateway.baseUrl, 'http://127.0.0.1:' + gateway.port)
    assert.equal(gateway.capabilities.toolsSupported, true)
    const token = gateway.issueToken('cli')
    const send = (path, body, hop) => fetch(gateway.baseUrl + path, {
      method: 'POST', body: JSON.stringify({ model, ...body }),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
        'x-smart-flash-session': 'local-hint', 'anthropic-version': '2023-06-01',
        ...(hop === undefined ? {} : { 'x-smart-flash-hop': hop }) },
    })
    for (const [hop, status, code] of [['1', 409, 'BRIDGE_LOOP'], ['00', 400, 'INVALID_HOP']]) {
      const blocked = await send('/v1/responses', { input: 'blocked' }, hop)
      assert.equal(blocked.status, status)
      assert.equal((await blocked.json()).error.code, code)
    }
    assert.equal(scopes.length, 0)
    assert.equal(pool.getUsageTotals().count, 0)
    for (const [wire, path, input] of inputs) {
      for (const stream of [false, true]) {
        const res = await send(path, { ...input, stream }, stream ? '0' : undefined)
        assert.equal(res.status, 200, wire)
        if (stream) await checkStream(wire, res)
        else checkJson(wire, await res.json())
        assert.equal(calls.at(-1).wire, wire)
        assert.equal(pool.getSnapshot().available, 1)
      }
    }
    assert.deepEqual(scopes, Array(6).fill('cli'))
    assert.equal(calls.length, 6)
    assert.equal(new Set(calls.map(t => t.session.id)).size, 6)
    assert.equal(new Set(calls.map(t => t.affinity.key)).size, 1)
    assert.equal(calls.at(-1).controls.anthropicVersion, '2023-06-01')
    assert.doesNotMatch(JSON.stringify(calls), /Bearer|local-hint/)
    const totals = { count: 6, input: 18, output: 12, cacheRead: 24, cacheWrite: 0, costUnits: 0 }
    assert.deepEqual(pool.getUsageTotals(), totals)
    const took = stopwatch()
    const report = await gateway.close()
    pool.close()
    const shutdownMs = took()
    assert.ok(report.settled)
    assert.deepEqual(report.unsettledIds, [])
    assert.ok(shutdownMs < 100, 'gateway and pool shutdown took ' + shutdownMs + ' ms')
    assert.equal(existsSync(path + '.lock'), false)
    pool = createPoolStore(path)
    assert.equal(pool.bootOwner(Date.now()).epoch, 2)
    assert.deepEqual(pool.getUsageTotals('shared'), totals)
    assert.equal(pool.getSnapshot().uncertain, 0)
    return { shutdownMs, requests: calls.length }
  } finally {
    await gateway?.close()
    pool?.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
