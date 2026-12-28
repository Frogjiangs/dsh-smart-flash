import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createFullGatewayOptions, createGateway } from '../../../../subscription/harness/gateway-server.mjs'
import type {
  GatewayEngine, GatewayOptions, GatewayTurn, ModelDescriptor,
} from '../../../../subscription/harness/gateway-server.mjs'
import type { Event, Usage, Wire } from '../../../../subscription/harness/harness-port.js'
import * as gemini from '../../../../subscription/harness/gemini-generate.mjs'
import { openPoolStore } from '../../../../subscription/harness/pool-store.mjs'
import { client, model, textReply, type ClientOptions } from './transcripts.ts'

export function descriptor(wire: Wire): ModelDescriptor {
  return {
    id: model, created: 1700000000, contextWindow: 128000, maxOutputTokens: 8192,
    capabilities: {
      wires: [wire], toolWires: [wire], streaming: true, reasoning: true,
      json_object: true, json_schema: true, parallel_tool_calls: true,
    },
    policy: {
      [wire]: {
        reasoningField: 'reasoning_content', thinkingModes: ['enabled', 'medium', 'auto'],
        parallelToolCalls: true, responseFormats: ['json_object', 'json_schema'], strictSchema: true,
      },
    },
  }
}

type Reply = (turn: GatewayTurn, signal: AbortSignal) => Iterable<Event> | AsyncIterable<Event>
type Options = { capacity?: number, history?: GatewayOptions['history'] }

// The provider is scripted. Admission, accounting, HTTP, cancellation and codecs stay live.
async function start(path: string, { capacity = 1, history }: Options) {
  const pool = openPoolStore(path)
  const turns: GatewayTurn[] = [], sends: GatewayTurn[] = [], cancelled: string[] = []
  const settled: string[] = [], lookups: string[] = []
  const grants = new Map<string, readonly ModelDescriptor[]>()
  const engine: GatewayEngine & { reply: Reply } = {
    reply: () => textReply(),
    async *run(turn, signal) {
      signal.throwIfAborted()
      turns.push(turn)
      const { requestId, session, deadline } = turn
      const acquired = pool.acquireLease({
        attemptId: requestId, requestId, scope: session.scope, deadline,
        attemptNo: 1, accountId: 'subscription', host: 'gateway',
      }, Date.now())
      if (!acquired.ok) {
        yield { kind: 'error', code: acquired.reason, status: 429 }
        return
      }
      const { leaseId, epoch } = acquired.lease
      let usage: Usage = {}, outcome = 'unknown'
      try {
        assert.ok(pool.armLease(leaseId, epoch, Date.now()).ok)
        assert.ok(pool.activateLease(leaseId, epoch, Date.now()).ok)
        sends.push(turn)
        yield { kind: 'start', id: 'resp_' + requestId }
        for await (const event of engine.reply(turn, signal)) {
          signal.throwIfAborted()
          if (event.kind === 'usage') usage = { ...usage, ...event.usage }
          if (event.kind === 'finish') outcome = 'ok'
          yield event
        }
      } finally {
        if (signal.aborted) {
          outcome = 'cancelled'
          cancelled.push(requestId)
        }
        assert.ok(pool.finishLease(leaseId, epoch, Date.now(), { usage, outcome }).ok)
        settled.push(requestId)
      }
    },
  }

  try {
    assert.ok('epoch' in pool.bootOwner(Date.now()))
    assert.ok(pool.upsertAccount('subscription', { quotaRev: 1, cap: capacity }, Date.now()))
    const codecs = { ...createFullGatewayOptions().codecs, gemini }
    const gateway = await createGateway(engine, createFullGatewayOptions(codecs, {
      port: 0, history,
      listModels(scope) {
        lookups.push(scope)
        return grants.get(scope) ?? []
      },
    }))
    function issue(id: Parameters<typeof client>[0], wire: Wire, options: ClientOptions & {
      scope?: string, models?: readonly ModelDescriptor[],
    } = {}) {
      const scope = options.scope ?? id
      grants.set(scope, options.models ?? [descriptor(wire)])
      return client(id, wire, gateway.port, gateway.issueToken(scope), options)
    }
    return { gateway, issue, engine, turns, sends, cancelled, lookups, pool, settled }
  } catch (err) {
    pool.close()
    throw err
  }
}

type Fixture = Awaited<ReturnType<typeof start>>
export async function loopback(run: (fixture: Fixture) => Promise<void>, options: Options = {}) {
  const dir = mkdtempSync(join(import.meta.dirname, '.loopback-'))
  try {
    const fixture = await start(join(dir, 'pool.sqlite'), options)
    const { gateway, pool, sends, settled } = fixture
    try {
      assert.equal(gateway.baseUrl, 'http://127.0.0.1:' + gateway.port)
      assert.deepEqual(gateway.capabilities.toolWires, ['chat', 'responses', 'messages', 'gemini'])
      await run(fixture)
    } finally {
      try {
        const report = await gateway.close()
        assert.ok(report.settled)
        assert.deepEqual(report.unsettledIds, [])
        assert.deepEqual(settled.sort(), sends.map(t => t.requestId).sort())
        const { held, active, uncertain } = pool.getSnapshot()
        assert.deepEqual([held, active, uncertain], [0, 0, 0])
      } finally {
        pool.close()
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function checkTurn(turn: GatewayTurn, scope: string, wire: Wire) {
  assert.equal(turn.model, model)
  assert.equal(turn.wire, wire)
  assert.equal(turn.session.scope, scope)
  assert.equal(turn.session.source, 'gateway')
  assert.equal(turn.session.subscriptionOnly, true)
  assert.ok(turn.requestId && turn.session.id)
  assert.doesNotMatch(JSON.stringify(turn), /Bearer |x-api-key|x-goog-api-key/i)
}
