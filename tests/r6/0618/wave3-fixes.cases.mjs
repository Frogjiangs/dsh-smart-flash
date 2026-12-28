// Run with `node --test`. SF_ROOT=<repo> tests an unfixed checkout (Red -> Green).
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { existsSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const norm = p => (process.platform === 'win32' ? p.toLowerCase() : p)
const sfRoot = process.env.SF_ROOT ? resolve(process.env.SF_ROOT) : undefined
const inRepo = !sfRoot && existsSync(join(here, 'subscription/harness/gateway-server.mjs'))
const roots = sfRoot ? [sfRoot] : inRepo ? [here] : [here, resolve(here, '../../repo/base/dsh-smart-flash')]
const locate = rel => roots.map(r => join(r, rel)).find(existsSync)
if (!inRepo) registerHooks({
  resolve(specifier, context, next) {
    if (/^\.\.?\//.test(specifier) && context.parentURL?.startsWith('file:')) {
      const parent = resolve(fileURLToPath(context.parentURL))
      const base = roots.find(r => norm(parent).startsWith(norm(r + sep)))
      const hit = base && locate(join(dirname(relative(base, parent)), specifier))
      if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true }
    }
    return next(specifier, context)
  },
})
const load = rel => import(pathToFileURL(locate(rel)).href)

const [{ authenticateGatewayRequest, createTokenIssuer }, { createGateway, createFullGatewayOptions },
  { renderHarnessPlan }, { toChatRequest }, { createGatewayHistory }, { decodeChatRequest },
  { decodeResponsesRequest }, { decodeMessagesRequest }, { decodeGeminiRequest },
  { CATALOG_PROFILES_0615, getCatalogProfile }] = inRepo
  ? await Promise.all([
    import('../../../subscription/harness/loopback-security.mjs'),
    import('../../../subscription/harness/gateway-server.mjs'),
    import('../../../subscription/harness/templates/index.mjs'),
    import('../../../subscription/gateway-request.ts'),
    import('../../../subscription/gateway-history.ts'),
    import('../../../subscription/harness/openai-chat.mjs'),
    import('../../../subscription/harness/openai-responses.mjs'),
    import('../../../subscription/harness/anthropic-messages.mjs'),
    import('../../../subscription/harness/gemini-generate.mjs'),
    import('../../../subscription/profiles/catalog-0615.mjs'),
  ])
  : await Promise.all([
    'subscription/harness/loopback-security.mjs', 'subscription/harness/gateway-server.mjs',
    'subscription/harness/templates/index.mjs', 'subscription/gateway-request.ts',
    'subscription/gateway-history.ts', 'subscription/harness/openai-chat.mjs',
    'subscription/harness/openai-responses.mjs', 'subscription/harness/anthropic-messages.mjs',
    'subscription/harness/gemini-generate.mjs', 'subscription/profiles/catalog-0615.mjs',
  ].map(load))

const MODEL = 'deepseek-v4.1-flash-1214'
const CJK = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/u
const flipCase = s => {
  const i = s.search(/[A-Za-z]/), c = s[i]
  return s.slice(0, i) + (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()) + s.slice(i + 1)
}
const rawPost = (port, path, headers) => new Promise((done, reject) => {
  const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', agent: false,
    headers: ['Host', '127.0.0.1:' + port, ...headers, 'Expect', '100-continue', 'Content-Length', '64'] }, res => {
    let data = ''
    res.setEncoding('utf8').on('data', chunk => { data += chunk })
    res.on('end', () => done({ status: res.statusCode, data })).on('error', reject)
  })
  req.on('error', reject).on('continue', () => req.destroy(new Error('Unauthorized upload was accepted')))
  req.setTimeout(2000, () => req.destroy(new Error('Request timed out'))).flushHeaders()
})

export function registerWave3Fixes(test) {
  test('CodeBuddy identical Authorization + x-api-key passes via timingSafeEqual; mismatches, duplicates and Google mixes fail', () => {
    const issuer = createTokenIssuer(), host = '127.0.0.1:52109'
    const tok = issuer.issue('codebuddy'), other = issuer.issue('other'), forged = 'Z'.repeat(43), flipped = flipCase(tok)
    const authReq = rawHeaders => authenticateGatewayRequest(
      { socket: { remoteAddress: '127.0.0.1', localPort: 52109 }, method: 'POST', url: '/v1/chat/completions', rawHeaders }, issuer,
    )
    const compare = crypto.timingSafeEqual, lengths = []
    crypto.timingSafeEqual = (a, b) => { lengths.push([a.byteLength, b.byteLength]); return compare(a, b) }
    syncBuiltinESMExports()
    try {
      for (const pairs of [
        ['Authorization', 'Bearer ' + tok, 'x-api-key', tok], ['x-api-key', tok, 'Authorization', 'Bearer ' + tok],
        ['X-API-KEY', tok, 'AUTHORIZATION', 'bEaReR ' + tok],
      ]) assert.equal(authReq(['Host', host, ...pairs]).clientId, 'codebuddy')
      // 3 dual-header calls * (1 pair digest compare + 2 client digest compares) = 9 fixed 32-byte checks.
      assert.deepEqual(lengths, Array(9).fill([32, 32]))
      lengths.length = 0
      for (const pair of [['Authorization', 'Bearer ' + tok], ['x-api-key', tok], ['x-goog-api-key', tok]]) {
        assert.equal(authReq(['Host', host, ...pair]).clientId, 'codebuddy')
      }
      assert.deepEqual(lengths, Array(6).fill([32, 32]))
    } finally { crypto.timingSafeEqual = compare; syncBuiltinESMExports() }
    for (const extra of [
      ['Authorization', 'Bearer ' + tok, 'x-api-key', other], ['x-api-key', tok, 'Authorization', 'Bearer ' + other],
      ['Authorization', 'Bearer ' + tok, 'x-api-key', flipped], ['Authorization', 'Bearer ' + tok, 'x-api-key', ''],
      ['Authorization', '', 'x-api-key', tok], ['Authorization', 'Bearer ' + tok, 'x-api-key', 'Bearer ' + tok],
      ['Authorization', tok, 'x-api-key', tok], ['Authorization', 'Bearer ' + forged, 'x-api-key', forged],
      ['Authorization', 'Bearer ' + tok, 'Authorization', 'Bearer ' + tok], ['x-api-key', tok, 'x-api-key', tok],
      ['x-goog-api-key', tok, 'x-goog-api-key', tok], ['Authorization', 'Bearer ' + tok, 'x-api-key', tok, 'Authorization', 'Bearer ' + tok],
      ['Authorization', 'Bearer ' + tok, 'x-api-key', tok, 'x-api-key', tok], ['x-goog-api-key', tok, 'Authorization', 'Bearer ' + tok],
      ['Authorization', 'Bearer ' + tok, 'x-goog-api-key', tok], ['x-goog-api-key', tok, 'x-api-key', tok],
      ['x-api-key', tok, 'x-goog-api-key', tok], ['Authorization', 'Bearer ' + tok, 'x-api-key', tok, 'x-goog-api-key', tok],
      ['x-goog-api-key', '', 'Authorization', 'Bearer ' + tok],
    ]) assert.throws(() => authReq(['Host', host, ...extra]), { code: 'UNAUTHORIZED', message: 'UNAUTHORIZED' }, extra.join(','))
  })

  test('live loopback gateway accepts CodeBuddy dual headers and rejects invalid pairs before 100-continue or lookup', async () => {
    const lookups = [], turns = []
    const engine = { async *run(turn) {
      turns.push(turn)
      yield { kind: 'start', id: 'w3' }; yield { kind: 'open', index: 0, block: { kind: 'text', value: 'ok' } }
      yield { kind: 'close', index: 0 }; yield { kind: 'finish', reason: 'stop' }
    } }
    const gateway = await createGateway(engine, createFullGatewayOptions({
      listModels(clientId) { lookups.push(clientId); return [{ id: MODEL }] },
    }))
    try {
      const tok = gateway.issueToken('codebuddy'), other = gateway.issueToken('other')
      const okRes = await fetch(gateway.baseUrl + '/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': tok, authorization: 'Bearer ' + tok },
        body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }),
      })
      assert.equal(okRes.status, 200)
      const okText = await okRes.text()
      assert.match(okText, /"content":"ok"/)
      assert.ok(!okText.includes(tok) && turns.length === 1 && lookups.length === 1)
      for (const bad of [
        ['Authorization', 'Bearer ' + tok, 'x-api-key', other], ['Authorization', 'Bearer ' + tok, 'Authorization', 'Bearer ' + tok],
        ['x-api-key', tok, 'x-api-key', tok], ['x-goog-api-key', tok, 'Authorization', 'Bearer ' + tok],
        ['x-goog-api-key', tok, 'x-api-key', tok],
      ]) {
        const res = await rawPost(gateway.port, '/v1/chat/completions', bad)
        assert.equal(res.status, 401, bad.join(','))
        assert.equal(JSON.parse(res.data).error.code, 'UNAUTHORIZED')
        assert.ok(!res.data.includes(tok) && !res.data.includes(other))
      }
      assert.deepEqual([lookups.length, turns.length], [1, 1])
    } finally {
      await gateway.close()
    }
  })

  test('Codewhale launch command uses headless exec and bilingual TUI guidance across all 3 wires', () => {
    for (const wire of ['chat', 'responses', 'messages']) {
      const en = renderHarnessPlan('codewhale', { port: 18432, model: MODEL, wire, lang: 'en' })
      const zh = renderHarnessPlan('codewhale', { port: 18432, model: MODEL, wire, lang: 'zh' })
      const command = 'codewhale --provider smart-flash exec task'
      for (const { guide } of [en, zh]) assert.equal(guide.launch.split('\n').at(-2).trim(), command)
      assert.equal(zh.guide.snippet, en.guide.snippet)
      assert.deepEqual(zh.patch.value, en.patch.value)
      assert.doesNotMatch(en.guide.snippet, /^provider\s*=/m)
      assert.doesNotMatch(en.guide.text, CJK)
      assert.match(zh.guide.text, CJK)
      assert.match(zh.guide.text, /启动命令：\n\([\s\S]*codewhale --provider smart-flash exec task/)
      for (const text of [en.guide.text, zh.guide.text]) {
        for (const re of [/\/model/, /F3/, /provider = "smart-flash"/, /config\.toml/]) assert.match(text, re)
      }
    }
  })

  test('all 4 wires emit zero developer roles upstream when Bailian supportsDeveloperRole is false', () => {
    const bailianIds = ['bailian-coding-plan', 'bailian-coding-cn', 'qwen-token-plan-individual', 'qwen-token-plan-individual-cn',
      'qwen-bailian-token-global', 'qwen-bailian-token-cn', 'qwen-token-plan', 'qwen-token-plan-cn']
    for (const id of bailianIds) assert.equal(getCatalogProfile(id)?.supportsDeveloperRole, false, id)
    for (const p of CATALOG_PROFILES_0615) if (/^(?:qwen|bailian)/.test(p.id)) assert.equal(p.supportsDeveloperRole, false, p.id)

    const products = [getCatalogProfile('bailian-coding-plan'), getCatalogProfile('qwen-token-plan-individual'),
      { ...getCatalogProfile('go'), supportsDeveloperRole: undefined }]
    const kept = { ...getCatalogProfile('go'), supportsDeveloperRole: true }
    const rolesOf = (turn, product) => toChatRequest(turn, { target: { model: 'qwen3.7-plus' }, product }).messages.map(m => m.role)

    const chatTurn = decodeChatRequest({ model: MODEL, messages: [{ role: 'system', content: 'S' },
      { role: 'developer', content: 'D1' }, { role: 'user', content: 'U' }, { role: 'developer', content: [{ type: 'text', text: 'D2' }] }] })
    const respTurn1 = decodeResponsesRequest({ model: MODEL, instructions: 'Sys1', input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Dev1' }] },
      { role: 'developer', content: 'Dev2' }, { role: 'user', content: 'Hi' }] })
    const hist = createGatewayHistory()
    hist.bind(respTurn1, 'k1')
    hist.remember(respTurn1, { id: 'resp_1', status: 'completed', output: [{ type: 'message', id: 'm1', content: [{ text: 'Hello' }] }] }, 0)
    const respTurn2 = decodeResponsesRequest({ model: MODEL, previous_response_id: 'resp_1', instructions: 'Sys2',
      input: [{ role: 'developer', content: 'Dev3' }, { role: 'user', content: 'Next' }] },
    { resolvePreviousResponse: id => hist.resolve(respTurn1.session.scope, MODEL, id) })
    const msgTurn = decodeMessagesRequest({ model: MODEL, max_tokens: 64, system: [{ type: 'text', text: 'Sys' }],
      messages: [{ role: 'user', content: 'Hi' }] })
    const gemTurn = decodeGeminiRequest({ model: MODEL, systemInstruction: { parts: [{ text: 'Sys' }] },
      contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] })

    for (const product of products) {
      assert.deepEqual(rolesOf(chatTurn, product), ['system', 'system', 'user', 'system'])
      assert.deepEqual(rolesOf(respTurn1, product), ['system', 'system', 'system', 'user'])
      assert.deepEqual(rolesOf(respTurn2, product), ['system', 'system', 'system', 'user', 'assistant', 'system', 'user'])
      assert.deepEqual(rolesOf(msgTurn, product), ['system', 'user'])
      assert.deepEqual(rolesOf(gemTurn, product), ['system', 'user'])
    }
    assert.equal(chatTurn.messages[1].role, 'developer')
    assert.deepEqual(rolesOf(chatTurn, kept), ['system', 'developer', 'user', 'developer'])
    assert.deepEqual(rolesOf(respTurn2, kept), ['system', 'developer', 'developer', 'user', 'assistant', 'developer', 'user'])
    assert.throws(() => decodeMessagesRequest({ model: MODEL, max_tokens: 64, messages: [{ role: 'developer', content: 'D' }] }), { code: 'INVALID_ROLE' })
    assert.throws(() => decodeGeminiRequest({ model: MODEL, contents: [{ role: 'developer', parts: [{ text: 'D' }] }] }), { code: 'INVALID_ROLE' })
  })
}

if (import.meta.main) registerWave3Fixes((await import('node:test')).test)
