import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { request } from 'node:http'
import { test } from 'node:test'
import { parseGatewayTarget } from '../../../subscription/harness/gateway-target.mjs'
import { createGateway, createFullGatewayOptions } from '../../../subscription/harness/gateway-server.mjs'
import {
  GATEWAY_HINT_CODES,
  enrichGatewayErrorPayload,
  formatGatewayErrorHint,
  gatewayRefusal,
} from '../../../subscription/harness/error-hints.mjs'
import * as gemini from '../../../subscription/harness/gemini-generate.mjs'

const CJK = /[\u2e80-\u9fff\uff00-\uffef]/
const ERROR_HINTS_URL = new URL('../../../subscription/harness/error-hints.mjs', import.meta.url).href

const CATALOG_ROWS = [
  { id: 'deepseek-v4.1-flash-1214', capabilities: { wires: ['chat', 'responses', 'messages', 'gemini'] } },
  { id: 'deepseek/model+v:1214', capabilities: { wires: ['chat', 'messages'] } },
  { id: 'flash-beta-2', capabilities: { wires: ['chat', 'responses'] } },
  { id: 'flash-gamma-3', capabilities: { wires: ['chat'] } },
]

async function startGateway(t, rows = CATALOG_ROWS) {
  const seen = { inferCalls: 0, listClients: [] }
  const engine = {
    async *run() {
      seen.inferCalls++
      yield { kind: 'finish', reason: 'stop' }
    },
  }
  const codecs = { ...createFullGatewayOptions().codecs, gemini }
  const gateway = await createGateway(
    engine,
    createFullGatewayOptions(codecs, {
      listModels(clientId) {
        seen.listClients.push(clientId)
        if (clientId === 'beta') return ['beta-only-model']
        return rows
      },
    }),
  )
  t.after(() => gateway.close())
  const token = gateway.issueToken('alpha')
  return { gateway, token, seen }
}

function rawRequest(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path, method, headers, agent: false },
      res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json
          try { json = JSON.parse(text) } catch { /* non-JSON */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json })
        })
      },
    )
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

// ---------------------------------------------------------------------------
// P2-2: GET /v1/models read-only query parameters (limit, after_id, beta=true)
// ---------------------------------------------------------------------------

test('P2-2: parseGatewayTarget accepts validated limit, after_id, and beta=true on GET /v1/models', () => {
  assert.deepEqual(parseGatewayTarget('GET', '/v1/models'), { kind: 'list' })
  assert.deepEqual(parseGatewayTarget('GET', '/v1/models?beta=true'), { kind: 'list' })
  assert.deepEqual(parseGatewayTarget('GET', '/v1/models?limit=20'), { kind: 'list', limit: 20 })
  assert.deepEqual(parseGatewayTarget('GET', '/v1/models?limit=1'), { kind: 'list', limit: 1 })
  assert.deepEqual(
    parseGatewayTarget('GET', '/v1/models?after_id=deepseek-v4.1-flash-1214'),
    { kind: 'list', afterId: 'deepseek-v4.1-flash-1214' },
  )
  assert.deepEqual(
    parseGatewayTarget('GET', '/v1/models?after_id=deepseek%2Fmodel%2Bv%3A1214'),
    { kind: 'list', afterId: 'deepseek/model+v:1214' },
  )
  assert.deepEqual(
    parseGatewayTarget('GET', '/v1/models?after_id=deepseek/model+v:1214'),
    { kind: 'list', afterId: 'deepseek/model+v:1214' },
  )
  assert.deepEqual(
    parseGatewayTarget('GET', '/v1/models?limit=20&after_id=deepseek-v4.1-flash-1214&beta=true'),
    { kind: 'list', limit: 20, afterId: 'deepseek-v4.1-flash-1214' },
  )
  assert.deepEqual(
    parseGatewayTarget('GET', '/v1/models?beta=true&after_id=flash-beta-2&limit=2'),
    { kind: 'list', limit: 2, afterId: 'flash-beta-2' },
  )
  // Codex client_version continues to resolve as codex-list.
  assert.deepEqual(
    parseGatewayTarget('GET', '/v1/models?client_version=0.181.0-alpha.34'),
    { kind: 'codex-list' },
  )
})

test('P2-2: parseGatewayTarget rejects unknown, duplicate, or malformed /v1/models query parameters', () => {
  const badQueries = [
    '',
    'limit=',
    'limit=0',
    'limit=-1',
    'limit=01',
    'limit=1.5',
    'limit=1e2',
    'limit=+5',
    'limit=%31',
    'limit=abc',
    'limit=9007199254740992',
    'limit=99999999999999999999',
    'limit=1&limit=2',
    'after_id=',
    'after_id=..',
    'after_id=a/..',
    'after_id=a%2f.',
    'after_id=a%252Fb',
    'after_id=bad@id',
    'after_id=a%20b',
    'after_id=a=b',
    'after_id=a?b',
    'after_id=%',
    'after_id=' + 'a'.repeat(129),
    'after_id=m1&after_id=m2',
    'beta=',
    'beta=false',
    'beta=1',
    'beta=TRUE',
    'beta=%74rue',
    'beta',
    'beta=true&beta=true',
    'b%65ta=true',
    'before_id=m1',
    'unknown=1',
    'key=TEST_ONLY_KEY',
    'beta=true&key=TEST_ONLY_KEY',
    'client_version=1.0&limit=10',
    'limit=10&',
    '&limit=10',
    'limit=10&&beta=true',
    '=10',
  ]
  for (const query of badQueries) {
    assert.throws(
      () => parseGatewayTarget('GET', '/v1/models?' + query),
      { code: 'INVALID_TARGET', message: 'INVALID_TARGET' },
      'expected INVALID_TARGET for ?' + query,
    )
  }
  for (const [method, url] of [
    ['POST', '/v1/models?limit=10'],
    ['GET', '/v1/models/deepseek-v4.1-flash-1214?limit=10'],
    ['GET', '/v1/models/deepseek-v4.1-flash-1214?beta=true'],
    ['GET', '/healthz?beta=true'],
    ['POST', '/v1/chat/completions?limit=10'],
  ]) {
    assert.throws(
      () => parseGatewayTarget(method, url),
      { code: 'INVALID_TARGET', message: 'INVALID_TARGET' },
      `expected INVALID_TARGET for ${method} ${url}`,
    )
  }
})

test('P2-2: gateway-server slices GET /v1/models by limit and after_id and safely ignores beta=true', async t => {
  const { gateway, token, seen } = await startGateway(t)
  const auth = { authorization: 'Bearer ' + token }
  const get = path => fetch(gateway.baseUrl + path, { headers: auth })

  // Unparameterized and beta=true return the full model list with identical shape.
  const full = await (await get('/v1/models')).json()
  const betaOnly = await (await get('/v1/models?beta=true')).json()
  assert.deepEqual(betaOnly, full)
  assert.equal(full.object, 'list')
  assert.deepEqual(full.data.map(m => m.id), CATALOG_ROWS.map(r => r.id))

  // limit slices from the beginning and reports pagination cursors.
  const page1Res = await get('/v1/models?limit=2&beta=true')
  assert.equal(page1Res.status, 200)
  const page1 = await page1Res.json()
  assert.equal(page1.object, 'list')
  assert.deepEqual(page1.capabilities, gateway.capabilities)
  assert.deepEqual(page1.data.map(m => m.id), ['deepseek-v4.1-flash-1214', 'deepseek/model+v:1214'])
  assert.equal(page1.has_more, true)
  assert.equal(page1.first_id, 'deepseek-v4.1-flash-1214')
  assert.equal(page1.last_id, 'deepseek/model+v:1214')

  // Encoded after_id advances cleanly past the cursor.
  const page2Res = await get('/v1/models?limit=2&after_id=' + encodeURIComponent(page1.last_id) + '&beta=true')
  assert.equal(page2Res.status, 200)
  const page2 = await page2Res.json()
  assert.deepEqual(page2.data.map(m => m.id), ['flash-beta-2', 'flash-gamma-3'])
  assert.equal(page2.has_more, false)
  assert.equal(page2.first_id, 'flash-beta-2')
  assert.equal(page2.last_id, 'flash-gamma-3')

  // Cursor at end of list or unknown/cross-client ID returns an empty page without leaking.
  for (const cursor of ['flash-gamma-3', 'beta-only-model', 'nonexistent-model']) {
    const emptyRes = await get('/v1/models?after_id=' + encodeURIComponent(cursor) + '&limit=5')
    assert.equal(emptyRes.status, 200)
    const empty = await emptyRes.json()
    assert.deepEqual(empty.data, [])
    assert.equal(empty.has_more, false)
    assert.equal(empty.first_id, null)
    assert.equal(empty.last_id, null)
    assert.equal(JSON.stringify(empty).includes(cursor), false)
  }

  // Malformed or unknown query parameters still fail with HTTP 400 INVALID_TARGET before model lookup.
  const beforeLookups = seen.listClients.length
  for (const badPath of [
    '/v1/models?limit=0',
    '/v1/models?after_id=..',
    '/v1/models?beta=false',
    '/v1/models?limit=2&extra=TEST_ONLY_VALUE',
  ]) {
    const badRes = await get(badPath)
    assert.equal(badRes.status, 400, badPath)
    const body = await badRes.json()
    assert.equal(body.error.code, 'INVALID_TARGET')
    assert.equal(JSON.stringify(body).includes('TEST_ONLY_VALUE'), false)
  }
  assert.equal(seen.listClients.length, beforeLookups)

  // Authentication is still enforced when valid query parameters are present.
  const unauth = await fetch(gateway.baseUrl + '/v1/models?limit=2&beta=true')
  assert.equal(unauth.status, 401)
  assert.equal(seen.inferCalls, 0)
})

// ---------------------------------------------------------------------------
// P2-3: Specific bilingual sanitized error hints (no fallback to UNKNOWN)
// ---------------------------------------------------------------------------

test('P2-3: ORIGIN_DENIED, PROXY_DENIED, not_found, INVALID_TARGET, and invalid_request map to exact bilingual hints', () => {
  const cases = [
    ['ORIGIN_DENIED', 'ORIGIN_DENIED', /origin|cors/i, /Origin|CORS/],
    ['PROXY_DENIED', 'PROXY_DENIED', /proxy|forwarding/i, /代理|转发/],
    ['not_found', 'NOT_FOUND', /endpoint|model|not found/i, /路径|模型|找不到/],
    ['NOT_FOUND', 'NOT_FOUND', /endpoint|model|not found/i, /路径|模型|找不到/],
    ['INVALID_TARGET', 'INVALID_TARGET', /path|query|malformed|parameter/i, /路径|查询参数|格式/],
    ['invalid_request', 'INVALID_REQUEST', /body|protocol|malformed|field/i, /请求体|协议|字段/],
    ['INVALID_REQUEST', 'INVALID_REQUEST', /body|protocol|malformed|field/i, /请求体|协议|字段/],
  ]

  for (const [inputCode, expectedCode, enPattern, zhPattern] of cases) {
    for (const ctx of [{}, { client: 'droid', model: 'deepseek-v4.1-flash-1214', port: 19000, tokenEnv: 'GATEWAY_KEY' }]) {
      const en = formatGatewayErrorHint(inputCode, ctx)
      const zh = formatGatewayErrorHint(inputCode, { ...ctx, lang: 'zh' })
      assert.equal(en.code, expectedCode, inputCode)
      assert.equal(zh.code, expectedCode, inputCode)
      assert.notEqual(en.code, 'UNKNOWN')
      assert.doesNotMatch(en.hint + (en.command ?? ''), CJK)
      assert.match(zh.hint, CJK)
      assert.match(en.hint, enPattern, inputCode + ' en hint')
      assert.match(zh.hint, zhPattern, inputCode + ' zh hint')
      assert.equal(zh.command, en.command)
      for (const { hint, command = '' } of [en, zh]) {
        assert.doesNotMatch(hint, /[{}]|undefined/)
        assert.match(command, /^$|^smart-flash (?:init|doctor|status)\b/)
      }
      assert.ok(Object.isFrozen(en))
      assert.ok(Object.isFrozen(zh))
      assert.deepEqual(formatGatewayErrorHint(inputCode, ctx), en)
    }
  }

  // Sanitization: untrusted secrets, prompts, or shell text are never echoed into the hint or command.
  const hostileValues = [
    'TEST_ONLY_CREDENTIAL_' + 'X'.repeat(30),
    'TEST_ONLY_PRIVATE_PROMPT text',
    'x; TEST_ONLY_SHELL',
    '$(TEST_ONLY_SUBSHELL)',
    'TEST_ONLY_LINE\nSECOND',
  ]
  for (const bad of hostileValues) {
    const context = { client: bad, model: bad, tokenEnv: bad, cap: bad, port: bad, lang: bad }
    for (const code of ['ORIGIN_DENIED', 'PROXY_DENIED', 'not_found', 'INVALID_TARGET', 'invalid_request']) {
      for (const out of [
        formatGatewayErrorHint(code, context),
        enrichGatewayErrorPayload({ error: { code, message: bad, param: bad } }, context),
        enrichGatewayErrorPayload(Object.assign(new Error(bad), { code }), context),
      ]) {
        assert.notEqual(out.code, 'UNKNOWN')
        assert.equal(JSON.stringify(out).includes(JSON.stringify(bad).slice(1, -1)), false)
      }
    }
  }

  // Unknown and prototype-key inputs still safely fall back to UNKNOWN, and frozen v1 list stays valid.
  for (const unknown of ['constructor', '__proto__', 'UNRECOGNIZED_CODE', undefined, null]) {
    assert.equal(formatGatewayErrorHint(unknown).code, 'UNKNOWN')
  }
  assert.ok(Array.isArray(GATEWAY_HINT_CODES) && GATEWAY_HINT_CODES.length > 0)
})

test('P2-3: live gateway error replies enrich directly to ORIGIN_DENIED, PROXY_DENIED, NOT_FOUND, INVALID_TARGET, and INVALID_REQUEST', async t => {
  const { gateway, token, seen } = await startGateway(t)
  const baseHeaders = { host: '127.0.0.1:' + gateway.port, authorization: 'Bearer ' + token }

  const liveCases = [
    ['ORIGIN_DENIED', 403, '/v1/models', { headers: { ...baseHeaders, origin: 'https://TEST_ONLY_ORIGIN.invalid' } }],
    ['PROXY_DENIED', 403, '/v1/models', { headers: { ...baseHeaders, forwarded: 'for=127.0.0.1' } }],
    ['NOT_FOUND', 404, '/v1/unknown-route', { headers: baseHeaders }],
    ['NOT_FOUND', 404, '/v1/models/missing-model-id', { headers: baseHeaders }],
    ['INVALID_TARGET', 400, '/v1/models?unknown=TEST_ONLY_PARAM', { headers: baseHeaders }],
    ['INVALID_REQUEST', 400, '/v1/chat/completions', { method: 'POST', headers: baseHeaders, body: '{broken' }],
    // Gemini error envelopes spell the code in error.message with spaces.
    ['ORIGIN_DENIED', 403, '/v1beta/models/deepseek-v4.1-flash-1214:generateContent', { method: 'POST', headers: { ...baseHeaders, origin: 'https://TEST_ONLY_ORIGIN.invalid' }, body: '{}' }],
    ['INVALID_TARGET', 400, '/v1beta/models/deepseek-v4.1-flash-1214:generateContent?bad=1', { method: 'POST', headers: baseHeaders, body: '{}' }],
    ['INVALID_REQUEST', 400, '/v1beta/models/deepseek-v4.1-flash-1214:generateContent', { method: 'POST', headers: baseHeaders, body: '{broken' }],
  ]

  for (const [expectedCode, expectedStatus, path, opts] of liveCases) {
    const res = await rawRequest(gateway.port, path, opts)
    assert.equal(res.status, expectedStatus, `${expectedCode} ${path}`)
    for (const lang of ['en', 'zh']) {
      const enriched = enrichGatewayErrorPayload(res.json, { status: res.status, lang, port: gateway.port })
      assert.equal(enriched.status, expectedStatus)
      assert.equal(enriched.code, expectedCode, `${path} (${lang})`)
      assert.notEqual(enriched.code, 'UNKNOWN')
      assert.equal(JSON.stringify(enriched).includes('TEST_ONLY_'), false)
      if (lang === 'zh') assert.match(enriched.hint, CJK)
      else assert.doesNotMatch(enriched.hint + (enriched.command ?? ''), CJK)
    }
  }
  assert.equal(seen.inferCalls, 0)
})

// ---------------------------------------------------------------------------
// P2-9b: gatewayRefusal DST fallback disambiguation across timezones
// ---------------------------------------------------------------------------

function runGatewayRefusalInTz(tz, calls) {
  const script = `
    import { gatewayRefusal } from ${JSON.stringify(ERROR_HINTS_URL)};
    const calls = JSON.parse(process.argv[1]);
    const out = calls.map(c => ({
      id: c.id,
      nowOff: new Date(c.now).getTimezoneOffset(),
      atOff: c.at === undefined ? null : new Date(c.at).getTimezoneOffset(),
      en: gatewayRefusal(c.reason ?? 'limits', { lang: 'en', at: c.at, now: c.now, guess: c.guess }),
      zh: gatewayRefusal(c.reason ?? 'limits', { lang: 'zh', at: c.at, now: c.now, guess: c.guess }),
    }));
    process.stdout.write(JSON.stringify(out));
  `
  const stdout = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', script, JSON.stringify(calls)],
    {
      env: { ...process.env, TZ: tz },
      encoding: 'utf8',
      windowsHide: true,
    },
  )
  return JSON.parse(stdout)
}

test('P2-9b: gatewayRefusal appends compact UTC offset across 60-min and 30-min DST transitions within 24h', () => {
  // 1) America/New_York: 60-min fall-back on 2026-11-01 (02:00 EDT -> 01:00 EST)
  const ny = runGatewayRefusalInTz('America/New_York', [
    {
      id: 'fallback-40m',
      now: Date.parse('2026-11-01T05:20:00Z'), // 01:20 EDT (UTC-4)
      at: Date.parse('2026-11-01T06:00:00Z'),  // 01:00 EST (UTC-5)
    },
    {
      id: 'fallback-guess',
      now: Date.parse('2026-11-01T05:20:00Z'),
      at: Date.parse('2026-11-01T06:00:00Z'),
      guess: true,
    },
    {
      id: 'fallback-cross-midnight',
      now: Date.parse('2026-11-01T03:00:00Z'), // Sat 23:00 EDT
      at: Date.parse('2026-11-01T06:30:00Z'),  // Sun 01:30 EST (3.5h later)
    },
    {
      id: 'fallback-over-24h',
      now: Date.parse('2026-10-30T16:00:00Z'), // Fri 12:00 EDT
      at: Date.parse('2026-11-02T17:00:00Z'),  // Mon 12:00 EST (73h later)
    },
    {
      id: 'same-offset-pre-fallback',
      now: Date.parse('2026-11-01T05:10:00Z'), // 01:10 EDT
      at: Date.parse('2026-11-01T05:40:00Z'),  // 01:40 EDT (still UTC-4)
    },
    {
      id: 'spring-forward',
      now: Date.parse('2026-03-08T06:30:00Z'), // 01:30 EST (UTC-5)
      at: Date.parse('2026-03-08T07:10:00Z'),  // 03:10 EDT (UTC-4)
    },
  ])
  const byId = list => Object.fromEntries(list.map(row => [row.id, row]))
  const nyMap = byId(ny)

  assert.deepEqual([nyMap['fallback-40m'].nowOff, nyMap['fallback-40m'].atOff], [240, 300])
  assert.match(nyMap['fallback-40m'].en, /Back around 01:00 UTC-5\./)
  assert.match(nyMap['fallback-40m'].zh, /约 01:00 UTC-5 恢复/)
  assert.match(nyMap['fallback-guess'].en, /Try again after 01:00 UTC-5\./)
  assert.match(nyMap['fallback-guess'].zh, /01:00 UTC-5 后再试/)
  assert.match(nyMap['fallback-cross-midnight'].en, /Nov 1, 01:30 UTC-5\./)
  assert.match(nyMap['fallback-cross-midnight'].zh, /11月1日 01:30 UTC-5 恢复/)
  // Beyond 24h: date + clock without UTC offset.
  assert.doesNotMatch(nyMap['fallback-over-24h'].en, /UTC/)
  assert.doesNotMatch(nyMap['fallback-over-24h'].zh, /UTC/)
  // Same offset before transition: no UTC offset.
  assert.doesNotMatch(nyMap['same-offset-pre-fallback'].en, /UTC/)
  assert.doesNotMatch(nyMap['same-offset-pre-fallback'].zh, /UTC/)
  // Spring-forward offset change within 24h also disambiguates.
  assert.match(nyMap['spring-forward'].en, /Back around 03:10 UTC-4\./)
  assert.match(nyMap['spring-forward'].zh, /约 03:10 UTC-4 恢复/)

  // 2) Pacific/Auckland: 60-min fall-back on 2026-04-05 (03:00 NZDT -> 02:00 NZST)
  const [ak] = runGatewayRefusalInTz('Pacific/Auckland', [{
    id: 'auckland',
    now: Date.parse('2026-04-04T13:20:00Z'), // 02:20 NZDT (UTC+13)
    at: Date.parse('2026-04-04T14:00:00Z'),  // 02:00 NZST (UTC+12)
  }])
  assert.deepEqual([ak.nowOff, ak.atOff], [-780, -720])
  assert.match(ak.en, /Back around 02:00 UTC\+12\./)
  assert.match(ak.zh, /约 02:00 UTC\+12 恢复/)

  // 3) Australia/Lord_Howe: 30-min fall-back on 2026-04-05 (02:00 LHDT -> 01:30 LHST)
  const [lh] = runGatewayRefusalInTz('Australia/Lord_Howe', [{
    id: 'lord-howe',
    now: Date.parse('2026-04-04T14:40:00Z'), // 01:40 LHDT (UTC+11)
    at: Date.parse('2026-04-04T15:00:00Z'),  // 01:30 LHST (UTC+10:30)
  }])
  assert.deepEqual([lh.nowOff, lh.atOff], [-660, -630])
  assert.match(lh.en, /Back around 01:30 UTC\+10:30\./)
  assert.match(lh.zh, /约 01:30 UTC\+10:30 恢复/)

  // 4) Europe/London: fall-back to UTC+0 (must format UTC+0, never UTC-0)
  const [ldn] = runGatewayRefusalInTz('Europe/London', [{
    id: 'london',
    now: Date.parse('2026-10-25T00:20:00Z'), // 01:20 BST (UTC+1)
    at: Date.parse('2026-10-25T01:00:00Z'),  // 01:00 GMT (UTC+0)
  }])
  assert.deepEqual([ldn.nowOff, ldn.atOff], [-60, 0])
  assert.match(ldn.en, /Back around 01:00 UTC\+0\./)
  assert.match(ldn.zh, /约 01:00 UTC\+0 恢复/)

  // 5) Asia/Shanghai: no DST change, output stays free of UTC offset
  const [sh] = runGatewayRefusalInTz('Asia/Shanghai', [{
    id: 'shanghai',
    now: Date.parse('2026-11-01T05:20:00Z'), // 13:20 CST (UTC+8)
    at: Date.parse('2026-11-01T06:00:00Z'),  // 14:00 CST (UTC+8)
  }])
  assert.deepEqual([sh.nowOff, sh.atOff], [-480, -480])
  assert.match(sh.en, /Back around 14:00\./)
  assert.match(sh.zh, /约 14:00 恢复/)
  assert.doesNotMatch(sh.en + sh.zh, /UTC/)

  // Sanity check in current process: non-finite / far-future `at` still omits `when`.
  for (const at of [undefined, Infinity, Date.now() + 400 * 86_400_000]) {
    assert.equal(
      gatewayRefusal('limits', { at, now: Date.now() }),
      'Smart Flash: eligible accounts reached their limits. See ⚡ in DSH.',
    )
  }
})
