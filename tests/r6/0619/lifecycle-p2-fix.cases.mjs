import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runStatus } from '../../../scripts/cli/status-cmd.mjs'
import { chatEvents } from '../../../subscription/gateway-events.ts'
import { createGatewayTelemetry, sanitizeClientId } from '../../../subscription/gateway-telemetry.mjs'
import { aggregateChatCompletion } from '../../../subscription/harness/openai-chat.mjs'
import { aggregateResponsesResponse } from '../../../subscription/harness/openai-responses.mjs'
import { aggregateMessagesResponse } from '../../../subscription/harness/anthropic-messages.mjs'
import { aggregateGeminiResponse } from '../../../subscription/harness/gemini-generate.mjs'
import { done, frame, model, ownerFixture } from '../0617/owner/fixture.ts'

const events = (raw, wire = 'chat') => Array.fromAsync(chatEvents([Buffer.from(raw)], wire, 'fixture'))
const marker = 'Fake7Id'
const list = (id, json) => runStatus({
  json, port: 18432, token: 'T'.repeat(43),
  fetchImpl: async (_, { headers }) => headers.authorization
    ? Response.json({ object: 'list', data: [{ id }] })
    : Response.json({ error: { code: 'UNAUTHORIZED' } }, { status: 401 }),
})

export function registerLifecycleP2Fix(test) {
  test('status rejects key-like model IDs before rendering text or JSON', async () => {
    for (const json of [false, true]) {
      const valid = 'vendor/' + model
      assert.equal((await list(valid, json)).models[0].id, valid)
      for (const prefix of ['sk-', 'sk-kimi-', 'sk-api-', 'SK_', 'vendor/sk-', 'tp-', 'Bearer ', 'Bearer:', 'ghp_']) {
        const result = await list(prefix + marker, json)
        assert.equal(result.checks.at(-1).id, 'models')
        assert.equal(JSON.stringify(result).includes(marker), false, prefix)
        assert.deepEqual(result.models, [])
      }
    }
  })

  test('short MiMo keys never reach either telemetry list, public MiMo IDs still work', () => {
    const t = createGatewayTelemetry()
    for (const prefix of ['tp-', 'TP-', 'vendor:tp-']) {
      const id = prefix + marker
      t.begin(id, 'chat')
      t.end(id, { status: 500 })
    }
    const { clients, recentErrors } = t.snapshot()
    assert.deepEqual([clients, recentErrors], [[], []])
    for (const id of ['mimo-code', 'mimo-cn-personal', 'http-client']) assert.equal(sanitizeClientId(id), id)
  })

  test('refusal fragments keep their own block beside ordinary content on all four wires', async () => {
    const raw = frame({ content: 'yes', refusal: '不' }) + frame({ refusal: '行' }) + frame({ content: '!' }) + done
    const chat = await events(raw)
    assert.deepEqual(chat.filter(e => e.kind === 'open').map(e => e.block.kind), ['text', 'refusal', 'text'])
    const message = aggregateChatCompletion(chat, { model }).choices[0].message
    assert.deepEqual([message.content, message.refusal], ['yes!', '不行'])
    const output = aggregateResponsesResponse(await events(raw, 'responses'), { model }).output
    assert.deepEqual(output.flatMap(m => m.content).map(p => p.text ?? p.refusal), ['yes', '不行', '!'])
    const only = frame({ refusal: 'DECLINED' }) + done
    assert.equal(aggregateChatCompletion(await events(only), { model }).choices[0].message.refusal, 'DECLINED')
    assert.equal(aggregateMessagesResponse(await events(only, 'messages'), { model }).content[0].text, 'DECLINED')
    assert.equal(aggregateGeminiResponse(await events(only, 'gemini')).candidates[0].content.parts[0].text, 'DECLINED')
    await assert.rejects(events(frame({ refusal: ['invalid'] }) + done), /INVALID_UPSTREAM_STREAM/)
  })

  test('after finish only empty refusal with usage is accepted', async () => {
    const tail = (refusal, usage) => events(frame({}, 'stop') + 'data: ' +
      JSON.stringify({ choices: [{ delta: { refusal } }], usage }) + '\n\ndata: [DONE]\n\n')
    const counts = { completion_tokens: 1 }
    for (const usage of [undefined, counts]) await assert.rejects(tail('late', usage), /INVALID_UPSTREAM_STREAM/)
    assert.deepEqual((await tail('', counts)).map(e => e.kind), ['start', 'usage', 'finish'])
  })

  for (const mode of ['directory', 'uneditable rules']) test('revoke keeps peers online with caps path ' + mode, async () => {
    const f = await ownerFixture()
    try {
      const { clientId, token } = await f.issue('pi', 'openai-chat')
      const peer = await f.issue('hermes', 'openai-chat')
      const caps = join(f.root, 'gateway', 'client-caps.v1.json')
      const saved = () => JSON.parse(readFileSync(join(f.root, 'gateway', 'clients.json'), 'utf8')).clients.map(c => c.clientId)
      assert.ok(saved().includes(clientId))
      if (mode === 'directory') mkdirSync(caps)
      else {
        const clients = { [clientId]: { maxConcurrent: 1 } }
        for (let i = 0; i < 64; i++) clients['c' + i] = { maxConcurrent: 1 }
        writeFileSync(caps, JSON.stringify({ schemaVersion: 1, clients }))
      }
      const state = await f.command({ kind: 'gatewayRevokeClient', clientId })
      assert.deepEqual(saved(), [peer.clientId])
      assert.deepEqual([state.phase, state.errorCode], ['running', undefined])
      assert.equal((await f.post(token)).status, 401)
      assert.equal((await f.post(peer.token)).status, 200)
    } finally { await f.close() }
  })

  test('failure to persist the revocation itself still stops the gateway', async () => {
    const f = await ownerFixture()
    try {
      const { clientId } = await f.issue('pi', 'openai-chat')
      const grants = join(f.root, 'gateway', 'clients.json')
      renameSync(grants, grants + '.bak')
      const state = await f.command({ kind: 'gatewayRevokeClient', clientId })
      assert.deepEqual([state.phase, state.errorCode], ['error', 'STORE_ERROR'])
    } finally { await f.close() }
  })
}

if (import.meta.main) registerLifecycleP2Fix((await import('node:test')).test)
