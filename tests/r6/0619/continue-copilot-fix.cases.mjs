import assert from 'node:assert/strict'
import { decodeMessagesRequest } from '../../../subscription/harness/anthropic-messages.mjs'
import { checkModelControls } from '../../../subscription/harness/model-controls.mjs'
import { createGateway, createFullGatewayOptions } from '../../../subscription/harness/gateway-server.mjs'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { FLASH_PUBLIC, describeModel } from '../../../subscription/profiles/gateway-policy.ts'
import * as launchers from '../../../subscription/harness/templates/launchers.mjs'
import { renderHarnessPlan } from '../../../subscription/harness/templates/index.mjs'

const ephem = { type: 'ephemeral' }
const req = (model, extra = {}) => ({
  model, max_tokens: 32000, stream: true,
  system: [{ type: 'text', text: 'You are Continue.', cache_control: ephem }],
  tools: [{ name: 'Read', input_schema: { type: 'object', properties: { filepath: { type: 'string' } } }, cache_control: ephem }],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Read item.txt', cache_control: ephem }] }],
  ...extra,
})

export function registerContinueCopilotFix(test) {
  test('Flash accepts the Messages headers sent by Docker Agent, Hermes and Gajae without relaxing request checks', async () => {
    const product = getCatalogProfile('go')
    const row = (id, model) => describeModel(id, [{ product, model, target: { model } }], ['messages'])
    const flash = row(FLASH_PUBLIC, 'deepseek-v4.1-flash'), plain = row('kimi-k2.5', 'kimi-k2.5')
    const streaming = 'fine-grained-tool-streaming-2025-05-14'
    const scoped = 'prompt-caching-scope-2026-01-05'
    const thinking = 'interleaved-thinking-2025-05-14'
    const context = 'context-management-2025-06-27'
    const engine = { async *run() {
      calls++
      yield { kind: 'open', index: 0, block: { kind: 'text', value: 'ok' } }
      yield { kind: 'close', index: 0 }
      yield { kind: 'finish', reason: 'stop' }
    } }
    let calls = 0
    const gw = await createGateway(engine, createFullGatewayOptions({ listModels: () => [flash, plain] }))
    try {
      const token = gw.issueToken('docker-agent')
      const post = async (beta, extra = {}, model = FLASH_PUBLIC) => {
        const res = await fetch(gw.baseUrl + '/v1/messages', {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': token, 'anthropic-beta': beta },
          body: JSON.stringify(req(model, { stream: false, ...extra })),
        })
        return [res.status, (await res.json()).error?.code]
      }
      for (const flags of [streaming, [thinking, streaming].join(','), [context, scoped, thinking].join(',')]) {
        assert.deepEqual(await post(flags), [200, undefined])
      }
      assert.deepEqual(await post(scoped, { cache_control: { type: 'ephemeral', scope: 'other' } }), [400, 'INVALID_CACHE_CONTROL'])
      assert.deepEqual(await post(context + ',' + scoped, { context_management: { edits: [{ type: 'clear_tool_uses_20250919' }] } }), [400, 'UNSUPPORTED_PARAMETER'])
      assert.deepEqual(await post(streaming + ',future-2099-01-01'), [400, 'UNSUPPORTED_BETA'])
      for (const flags of [streaming, scoped]) assert.deepEqual(await post(flags, {}, plain.id), [400, 'UNSUPPORTED_BETA'])
      assert.equal(calls, 3)
    } finally { await gw.close() }
  })

  test('Continue messages prompt-caching-2024-07-31 passes while unsupported betas still return 400 UNSUPPORTED_BETA', () => {
    const go = getCatalogProfile('go'), mimo = getCatalogProfile('mimo')
    const goFlash = describeModel(FLASH_PUBLIC, [{ product: go, target: { model: 'deepseek-v4.1-flash' } }], ['messages'])
    const goPlain = describeModel('kimi-k2.5', [{ product: go, model: 'kimi-k2.5', target: { model: 'kimi-k2.5' } }], ['messages'])
    const mimoRow = describeModel('mimo-v2.6-flash', [{ product: mimo, model: 'mimo-v2.6-flash', target: { model: 'mimo-v2.6-flash' } }], ['messages'])
    assert.deepEqual(goPlain.policy.messages.allowedBetas, [])
    for (const row of [goFlash, goPlain, mimoRow, { id: FLASH_PUBLIC, policy: { messages: {} } }]) {
      assert.equal(checkModelControls(decodeMessagesRequest(req(row.id), { headers: { 'anthropic-beta': 'prompt-caching-2024-07-31' } }), row).turn.model, row.id)
      assert.equal(checkModelControls(decodeMessagesRequest(req(row.id, { betas: ['prompt-caching-2024-07-31'] })), row).turn.model, row.id)
      for (const bad of ['structured-outputs-2025-11-13', 'bogus-beta-2099-01-01', 'prompt-caching-2024-07-31, structured-outputs-2025-11-13']) {
        assert.throws(() => checkModelControls(decodeMessagesRequest(req(row.id), { headers: { 'anthropic-beta': bad } }), row), { status: 400, code: 'UNSUPPORTED_BETA' })
      }
    }
    assert.throws(() => checkModelControls(decodeMessagesRequest(req('kimi-k2.5'), { headers: { 'anthropic-beta': 'context-management-2025-06-27' } }), goPlain),
      { status: 400, code: 'UNSUPPORTED_BETA', param: 'context_management' })
    assert.throws(() => checkModelControls(decodeMessagesRequest(req('mimo-v2.6-flash'), { headers: { 'anthropic-beta': 'effort-2025-11-24' } }), mimoRow),
      { status: 400, code: 'UNSUPPORTED_BETA', param: 'output_config.effort' })
    assert.throws(() => decodeMessagesRequest(req(FLASH_PUBLIC, { cache_control: { type: 'bad' } }),
      { headers: { 'anthropic-beta': 'prompt-caching-2024-07-31' } }), { status: 400, code: 'INVALID_CACHE_CONTROL' })
  })

  test('live loopback /v1/messages accepts prompt-caching-2024-07-31 and rejects structured-outputs/bogus betas', async () => {
    let calls = 0
    const engine = { async *run() { calls++; yield { kind: 'open', index: 0, block: { kind: 'text', value: 'ok' } }; yield { kind: 'close', index: 0 }; yield { kind: 'finish', reason: 'stop' } } }
    const flash = describeModel(FLASH_PUBLIC, [{ product: getCatalogProfile('go'), target: { model: 'deepseek-v4.1-flash' } }], ['messages'])
    const gw = await createGateway(engine, createFullGatewayOptions({ listModels: () => [flash] }))
    try {
      const tok = gw.issueToken('continue')
      const post = beta => fetch(gw.baseUrl + '/v1/messages', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': tok, 'anthropic-beta': beta }, body: JSON.stringify(req(FLASH_PUBLIC, { stream: false })),
      })
      assert.equal((await post('prompt-caching-2024-07-31')).status, 200)
      for (const beta of ['structured-outputs-2025-11-13', 'prompt-caching-2024-07-31, bogus-2026-01-01']) {
        const res = await post(beta); assert.equal(res.status, 400); assert.equal((await res.json()).error.code, 'UNSUPPORTED_BETA')
      }
      assert.equal(calls, 1)
    } finally { await gw.close() }
  })

  test('Copilot BYOK launcher clears GH_TOKEN/GITHUB_TOKEN/COPILOT_GITHUB_TOKEN in sh & pwsh across 3 wires', () => {
    assert.equal(typeof launchers.renderCopilotLaunch, 'function')
    assert.deepEqual(launchers.COPILOT_CLEAR, ['GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN'])
    for (const shell of ['sh', 'pwsh']) {
      for (const [wire, type, wireApi, base] of [
        ['chat', 'openai', 'completions', 'http://127.0.0.1:18432/v1'],
        ['responses', 'openai', 'responses', 'http://127.0.0.1:18432/v1'],
        ['messages', 'anthropic', undefined, 'http://127.0.0.1:18432'],
      ]) {
        const out = launchers.renderCopilotLaunch({ shell, wire, maxOutputTokens: 64000 })
        for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN']) assert.ok(out.includes(shell === 'sh' ? 'unset ' + k : '$env:' + k + ' = $null'), shell + ':' + k)
        assert.ok(out.includes('COPILOT_OFFLINE') && out.includes('COPILOT_PROVIDER_API_KEY') && out.includes(base) && out.includes(type))
        assert.ok(out.includes('COPILOT_PROVIDER_MAX_OUTPUT_TOKENS') && out.includes('64000') && !out.includes('/v1/v1'))
        assert.equal(out.includes('COPILOT_PROVIDER_WIRE_API'), Boolean(wireApi))
        if (wireApi) assert.ok(out.includes(wireApi))
      }
    }
    for (const bad of ['gemini', 'google']) assert.throws(() => launchers.renderCopilotLaunch({ wire: bad }), e => e.code === 'UNSUPPORTED_WIRE' && /\/interactions/.test(e.message) && /:generateContent/.test(e.message))
    for (const badEnv of ['GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN']) assert.throws(() => launchers.renderCopilotLaunch({ tokenEnv: badEnv }), TypeError)
    const cop = renderHarnessPlan('copilot-cli', { port: 18432, model: 'flash-1214', maxOutputTokens: 64000 })
    assert.equal(cop.guide.snippet, launchers.renderCopilotLaunch({ model: 'flash-1214', maxOutputTokens: 64000 }))
    assert.equal(cop.patch, undefined)
  })
}

if (import.meta.main) registerContinueCopilotFix((await import('node:test')).test)
