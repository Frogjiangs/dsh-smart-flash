import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { fileURLToPath } from 'node:url'
import {
  TELEMETRY_ERROR_CODES, TELEMETRY_WIRES, cleanErrorCode, createGatewayTelemetry,
  isGatewayTelemetrySnapshot, sanitizeClientId,
} from '../../../subscription/gateway-telemetry.mjs'
import * as esbuild from 'esbuild'
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { renderToStaticMarkup } from 'react-dom/server'
import { formatGatewayErrorHint } from '../../../subscription/harness/error-hints.mjs'

const own = new URL('../../../', import.meta.url)

const NODE_BUILTINS = new Set([...builtinModules, ...builtinModules.map(m => 'node:' + m)])
const CJK = /[\u2e80-\u9fff\uff00-\uffef]/
const FORBIDDEN_UI_API = /console\.|localStorage|sessionStorage|indexedDB|document\.cookie|dangerouslySetInnerHTML|innerHTML/

async function browserBundle(relPath) {
  const { metafile, outputFiles } = await esbuild.build({
    absWorkingDir: fileURLToPath(own), entryPoints: [fileURLToPath(new URL(relPath, own))],
    bundle: true, packages: 'external', write: false, metafile: true, outfile: 'out.js',
    platform: 'browser', format: 'cjs', target: 'es2022', jsx: 'automatic', logLevel: 'silent',
  })
  const externals = [...new Set(Object.values(metafile.outputs).flatMap(o => o.imports.map(i => i.path)))].sort()
  return { externals, code: outputFiles[0].text }
}

function loadCompiledPanel(code) {
  const mod = { exports: {} }
  const load = id => (id === 'react' ? React : id === 'react/jsx-runtime' ? jsxRuntime : (() => { throw new Error('Unexpected: ' + id) })())
  new Function('require', 'module', 'exports', code)(load, mod, mod.exports)
  return mod.exports
}

export function registerGatewayTelemetry(test) {
  test('bounded maxClients LRU eviction and 10k-step soak hold strict limits', () => {
    let clock = 1_000_000
    const tel = createGatewayTelemetry({ maxClients: 64, maxRecentErrors: 16, now: () => ++clock })
    for (let i = 0; i < 200; i++) {
      const id = `client-${String(i).padStart(3, '0')}`
      assert.equal(tel.begin(id, 'chat'), true)
      assert.equal(tel.end(id, { ok: true, status: 200 }), true)
    }
    const after200 = tel.snapshot()
    assert.deepEqual([after200.clients.length, after200.clients[0].clientId, after200.clients.at(-1).clientId], [64, 'client-199', 'client-136'])
    assert.equal(after200.clients.some(c => c.clientId === 'client-000'), false)

    // Active client survives ahead of newer idle clients during eviction.
    const activeTel = createGatewayTelemetry({ maxClients: 4, now: () => ++clock })
    activeTel.begin('sticky-active', 'messages')
    for (let i = 0; i < 8; i++) { activeTel.begin(`idle-${i}`, 'chat'); activeTel.end(`idle-${i}`, { ok: true }) }
    const activeSnap = activeTel.snapshot()
    assert.deepEqual([activeSnap.clients.length, activeSnap.clients[0].clientId, activeSnap.clients[0].activeCount], [4, 'sticky-active', 1])

    // 10k-step soak: strictly bounded map and recentErrors ring.
    const soak = createGatewayTelemetry({ maxClients: 64, maxRecentErrors: 16, now: () => ++clock })
    for (let i = 0; i < 10_000; i++) {
      const id = `soak-${i}`
      soak.begin(id, i % 2 === 0 ? 'openai-chat' : 'anthropic-messages')
      soak.end(id, i % 5 === 0 ? { ok: false, status: 429, errorCode: 'RATE_LIMITED' } : { ok: true, status: 200 })
    }
    const soakSnap = soak.snapshot()
    assert.deepEqual([soakSnap.clients.length, soakSnap.recentErrors.length, soakSnap.totalActive], [64, 16, 0])
  })

  test('strict zero-PII and zero-token scrubbing across clientId, wire, errorCode and extras', () => {
    let clock = 5000
    const tel = createGatewayTelemetry({ now: () => ++clock })
    const gwTok = 'aB3_'.repeat(10) + 'xyz', apiKey = ['sk', 'live', 'abc123456'].join('-')
    const secrets = [
      gwTok, 'T'.repeat(43), apiKey, ['sk', 'proj', '999'].join('_'),
      'ghp_' + 'a1b2c3'.repeat(5), 'Bearer ' + gwTok,
      'eyJ' + 'hbGciOiJIUzI1NiJ9.payload.sig', '0123456789abcdef'.repeat(2),
      '/Users/alice/.ssh/id_rsa', 'C:\\Users\\alice\\secrets.env', 'alice@corp.example',
      'Summarize my private prompt text', '__proto__', 'constructor', 'prototype',
    ]
    for (const bad of secrets) {
      assert.equal(sanitizeClientId(bad), null)
      assert.equal(tel.begin(bad, bad), false)
      assert.equal(tel.end(bad, { ok: false, errorCode: bad, prompt: bad, token: bad }), false)
    }
    const uuid = '550e8400-e29b-41d4-a716-446655440000'
    assert.deepEqual([sanitizeClientId(uuid), sanitizeClientId('claude-code!#'), sanitizeClientId('client-' + 'z'.repeat(80)).length],
      [uuid, 'claude-code', 64])

    assert.equal(tel.begin('claude-code', 'Bearer ' + apiKey), true)
    assert.equal(tel.end('claude-code', {
      ok: false, status: 500, errorCode: apiKey, modelCap: -99,
      prompt: 'TOP_SECRET_PROMPT', response: 'TOP_SECRET_REPLY',
      headers: { authorization: 'Bearer ' + gwTok }, path: '/etc/passwd', message: 'leak',
    }), true)
    assert.deepEqual([cleanErrorCode('upstream_error', 429), cleanErrorCode('bad-code', 401), cleanErrorCode('constructor')],
      ['RATE_LIMITED', 'UNAUTHORIZED', 'UNKNOWN'])

    const snap = tel.snapshot(), serialized = JSON.stringify(snap)
    assert.deepEqual([snap.clients.length, snap.clients[0].wire, snap.clients[0].lastErrorCode, snap.clients[0].lastModelCap],
      [1, 'unknown', 'UNKNOWN', null])
    for (const s of [...secrets, 'TOP_SECRET_PROMPT', 'TOP_SECRET_REPLY', '/etc/passwd']) {
      assert.equal(serialized.includes(s), false)
    }
    assert.deepEqual([...TELEMETRY_WIRES], ['openai-chat', 'openai-responses', 'anthropic-messages', 'gemini-generate'])
    assert.equal(TELEMETRY_ERROR_CODES.includes('INVALID_MAX_TOKENS'), true)
  })

  test('active-count floor at 0, removeClient on revoke, deterministic order and immutability', () => {
    let clock = 10_000
    const tel = createGatewayTelemetry({ now: () => clock })
    tel.end('codex-cli', { ok: true, status: 200, wire: 'responses' })
    tel.begin('claude-code', 'messages')
    tel.end('claude-code', { ok: false, status: 400, errorCode: 'INVALID_MAX_TOKENS', modelCap: 8192 })
    tel.end('claude-code', { ok: false, status: 400, errorCode: 'INVALID_MAX_TOKENS', modelCap: 8192 })
    clock = 10_500; tel.begin('hermes', 'chat')
    clock = 11_000; tel.begin('opencode', 'gemini')

    const snap = tel.snapshot()
    assert.equal(isGatewayTelemetrySnapshot(snap), true)
    assert.equal(isGatewayTelemetrySnapshot({ clients: [{ clientId: 'bad id' }], recentErrors: [], totalActive: 0, capturedAt: 1 }), false)
    assert.deepEqual(snap.clients.map(c => c.clientId), ['opencode', 'hermes', 'claude-code', 'codex-cli'])
    assert.deepEqual([snap.clients[2].activeCount, snap.clients[3].activeCount, snap.totalActive], [0, 0, 2])
    assert.equal(Object.isFrozen(snap) && Object.isFrozen(snap.clients) && Object.isFrozen(snap.clients[0]), true)
    assert.throws(() => { snap.clients[0].okCount = 999 }, TypeError)

    assert.equal(tel.removeClient('claude-code'), true)
    const afterRevoke = tel.snapshot()
    assert.equal(afterRevoke.clients.some(c => c.clientId === 'claude-code'), false)
    assert.equal(afterRevoke.recentErrors.some(e => e.clientId === 'claude-code'), false)
    tel.reset()
    assert.deepEqual([tel.snapshot().clients, tel.snapshot().recentErrors], [[], []])
  })

  test('esbuild browser-bundles both .mjs and .tsx with zero node:* imports', async () => {
    const mjs = await browserBundle('subscription/gateway-telemetry.mjs')
    const tsx = await browserBundle('subscription/client-gateway-telemetry.tsx')
    assert.deepEqual(mjs.externals, [])
    assert.deepEqual(tsx.externals, ['react', 'react/jsx-runtime'])
    for (const name of [...mjs.externals, ...tsx.externals]) assert.equal(NODE_BUILTINS.has(name), false)
    assert.doesNotMatch(mjs.code + tsx.code, /require\(["']node:|from ["']node:/)
    for (const rel of ['subscription/gateway-telemetry.mjs', 'subscription/client-gateway-telemetry.tsx']) {
      assert.doesNotMatch(readFileSync(fileURLToPath(new URL(rel, own)), 'utf8'), FORBIDDEN_UI_API)
    }
  })

  test('GatewayTelemetryPanel renders EN/ZH empty state, live clients, error hints and confirm flow', async () => {
    const { code } = await browserBundle('subscription/client-gateway-telemetry.tsx')
    const { GatewayTelemetryPanel, nextTelemetryConfirm, formatRelativeActivity } = loadCompiledPanel(code)

    const emptyEn = renderToStaticMarkup(React.createElement(GatewayTelemetryPanel, { lang: 'en' }))
    const emptyZh = renderToStaticMarkup(React.createElement(GatewayTelemetryPanel, { lang: 'zh' }))
    assert.match(emptyEn, /data-sfl="gateway-telemetry-empty"/)
    assert.doesNotMatch(emptyEn, CJK)
    assert.match(emptyZh, CJK)

    let clock = 100_000
    const tel = createGatewayTelemetry({ now: () => clock })
    tel.begin('droid', 'chat')
    tel.end('droid', { ok: false, status: 400, errorCode: 'INVALID_MAX_TOKENS', modelCap: 8192 })
    clock = 112_000
    tel.begin('claude-code', 'messages')
    const snap = tel.snapshot()
    const oneRetired = renderToStaticMarkup(React.createElement(GatewayTelemetryPanel, {
      snapshot: snap, lang: 'en', now: 120_000, onRotate: () => {}, onRevoke: () => {},
      clientMeta: { droid: { removalOnly: true } },
    }))
    assert.equal(oneRetired.match(/data-sfl="gateway-telemetry-rotate"/g)?.length, 1)
    assert.equal(oneRetired.match(/data-sfl="gateway-telemetry-revoke"/g)?.length, 2)

    for (const formatter of [formatGatewayErrorHint, undefined]) {
      const en = renderToStaticMarkup(React.createElement(GatewayTelemetryPanel, {
        snapshot: snap, lang: 'en', now: 120_000, cli: 'node "/installed/scripts/smart-flash-cli.mjs"', formatErrorHint: formatter, onRotate: () => {}, onRevoke: () => {},
      }))
      const zh = renderToStaticMarkup(React.createElement(GatewayTelemetryPanel, {
        snapshot: snap, lang: 'zh', now: 120_000, cli: 'node "/installed/scripts/smart-flash-cli.mjs"', formatErrorHint: formatter, onRotate: () => {}, onRevoke: () => {},
      }))
      assert.doesNotMatch(en, CJK)
      assert.match(zh, CJK)
      for (const html of [en, zh]) {
        assert.match(html, /smart-flash-cli\.mjs.*--max-output-tokens 8192/)
        assert.doesNotMatch(html, /INVALID_MAX_TOKENS/)
        assert.match(html, /data-sfl="gateway-telemetry-rotate"/)
        assert.match(html, /data-sfl="gateway-telemetry-revoke"/)
        assert.match(html, /OpenAI Chat/)
        assert.match(html, /Anthropic Messages/)
      }
    }
    assert.deepEqual([formatRelativeActivity(100_000, 112_000, 'en'), formatRelativeActivity(100_000, 112_000, 'zh')], ['12s ago', '12 秒前'])
    const ask = nextTelemetryConfirm(null, { type: 'ask', clientId: 'droid', action: 'revoke' })
    assert.deepEqual(ask, { clientId: 'droid', action: 'revoke' })
    assert.equal(nextTelemetryConfirm(ask, { type: 'ask', clientId: 'droid', action: 'revoke' }), null)
    assert.equal(nextTelemetryConfirm(ask, { type: 'done' }), null)
  })
}
