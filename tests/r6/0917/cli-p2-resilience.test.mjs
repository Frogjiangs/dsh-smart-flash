import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import test from 'node:test'
import { runCaps } from '../../../scripts/cli/caps-cmd.mjs'
import { decodeConfigBytes, detectUtf16Bom, mentionsSmartFlash } from '../../../scripts/cli/doctor-skip-policy.mjs'
import { runScan } from '../../../scripts/cli/scan-cmd.mjs'
import { runStatus } from '../../../scripts/cli/status-cmd.mjs'
import { runCli } from '../../../scripts/smart-flash-cli.mjs'
import { isModelId } from '../../../subscription/harness/gateway-target.mjs'
import * as catalogMod from '../../../subscription/profiles/catalog-0615.mjs'

const ROOT = new URL('../../../', import.meta.url)
const CJK = /[\u2e80-\u9fff\uff00-\uffef]/
const TOKEN = 'TEST_ONLY_GATEWAY_TOKEN_0000000000000000000'
assert.equal(TOKEN.length, 43)

const put = (file, body) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body) }
const makeTemp = prefix => mkdtempSync(join(tmpdir(), prefix))

function encodeUtf16(text, endian) {
  const body = Buffer.from(text, 'utf16le')
  if (endian === 'be') {
    body.swap16()
    return Buffer.concat([Buffer.from([0xfe, 0xff]), body])
  }
  return Buffer.concat([Buffer.from([0xff, 0xfe]), body])
}

async function withGatewayServer(modelsHandler, fn) {
  const server = createServer((req, res) => {
    const auth = req.headers.authorization || req.headers['x-api-key']
    if (req.url === '/v1/models') {
      if (auth !== 'Bearer ' + TOKEN && auth !== TOKEN) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(modelsHandler(req)))
      return
    }
    if (req.url === '/v1/messages/count_tokens' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ input_tokens: 12 }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    return await fn(server.address().port)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

function sectionOf(markdown, heading) {
  const parts = markdown.split(/^## /m)
  const hit = parts.find(part => part.startsWith(heading + '\n') || part.startsWith(heading + '\r\n'))
  assert.ok(hit, `missing section ## ${heading}`)
  return hit.slice(heading.length)
}

test('0916 cross-platform guard: cli-resilience.cases.mjs does not pass POSIX temp home with hardcoded win32', () => {
  const src = readFileSync(new URL('../0916/cli-resilience.cases.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /runScan\(\{\s*home,\s*env[^}]*platform:\s*'win32'/)
  assert.doesNotMatch(src, /const deps = \{\s*homedir:\s*home,\s*env:\s*\{\},\s*pathEntries:\s*\[\],\s*platform:\s*'win32'\s*\}/)

  // Synthetic Windows paths must work identically on both Windows and Linux
  const winHome = 'C:\\Users\\tester', winOutside = 'D:\\outside'
  for (const [label, env, expectedOutside] of [
    ['default', {}, 0],
    ['CODEX_HOME', { CODEX_HOME: winOutside }, 1],
    ['APPDATA', { APPDATA: win32.join(winOutside, 'Roaming') }, 12],
    ['APPDATA+LOCALAPPDATA', { APPDATA: win32.join(winOutside, 'Roaming'), LOCALAPPDATA: win32.join(winOutside, 'Local') }, 16],
    ['UNC APPDATA', { APPDATA: '\\\\fileserver\\profiles\\alice\\Roaming' }, 12],
  ]) {
    const res = runScan({ home: winHome, env, pathEntries: [], platform: 'win32', json: true })
    assert.deepEqual([res.ok, res.summary.detected, res.summary.unsafeLinks, res.summary.outsideHome ?? 0],
      [true, 0, 0, expectedOutside], label)
  }
})

test('P2-1: status accepts 43/44-char and -hf-/-ak- custom model names without reporting WRONG_SERVICE', async () => {
  const customIds = [
    'deepseek-v4.1-flash-1214',
    'qwen3-coder-480b-a35b-instruct-turbo-preview',
    'vendor/qwen3-coder-480b-a35b-instruct-turbo-preview',
    'custom-43-char-model-name-with-hyphens-v100',
    'my-hf-mirror-model',
    'team-ak-internal-model',
    'vendor/my-hf-ak-custom-model',
  ]
  assert.equal(customIds[1].length, 44)
  assert.equal(customIds[3].length, 43)

  await withGatewayServer(() => ({
    object: 'list',
    data: customIds.map(id => ({
      id, object: 'model', context_window: 128000, max_output_tokens: 8192,
      capabilities: { wires: ['chat', 'messages'] },
    })),
  }), async port => {
    const jsonRes = await runStatus({ port, token: TOKEN, json: true, probeWires: true })
    assert.equal(jsonRes.ok, true)
    assert.equal(jsonRes.error, undefined)
    assert.deepEqual(Object.keys(jsonRes).sort(), ['baseUrl', 'checks', 'models', 'ok'])
    assert.deepEqual(jsonRes.models.map(m => m.id), customIds)
    assert.ok(jsonRes.checks.every(c => c.state === 'pass'))

    const enRes = await runStatus({ port, token: TOKEN, lang: 'en' })
    const zhRes = await runStatus({ port, token: TOKEN, lang: 'zh' })
    assert.equal(enRes.ok, true)
    assert.equal(zhRes.ok, true)
    assert.doesNotMatch(enRes.text, CJK)
    for (const id of customIds) {
      assert.ok(enRes.text.includes(id), 'EN output missing ' + id)
      assert.ok(zhRes.text.includes(id), 'ZH output missing ' + id)
    }
  })
})

test('P2-1: status filters suspicious credential rows individually while preserving real credential blocking', async () => {
  const suspicious = [
    'hf_' + 'TESTONLY0123456789',
    'ak_' + 'TEST_ONLY_0123456789',
    'TEST_ONLY_' + 'a1b2c3d4'.repeat(4),
    'TESTONLY_Ab12Cd34Ef56-Gh78Ij90Kl12Mn34Op56Q',
    'bearer-TEST_ONLY_cred',
    'a' + TOKEN,
  ]

  // 1. Valid models mixed with suspicious rows -> valid models survive, suspicious rows hidden and never echoed
  await withGatewayServer(() => ({
    object: 'list',
    data: [
      { id: 'deepseek-v4.1-flash-1214', object: 'model' },
      ...suspicious.map(id => ({ id, object: 'model' })),
      { id: 'qwen3-coder-480b-a35b-instruct-turbo-preview', object: 'model' },
    ],
  }), async port => {
    const jsonRes = await runStatus({ port, token: TOKEN, json: true })
    const enRes = await runStatus({ port, token: TOKEN, lang: 'en' })
    const zhRes = await runStatus({ port, token: TOKEN, lang: 'zh' })
    assert.equal(jsonRes.ok, true)
    assert.deepEqual(jsonRes.models.map(m => m.id), [
      'deepseek-v4.1-flash-1214',
      'qwen3-coder-480b-a35b-instruct-turbo-preview',
    ])
    const modelsCheckEn = enRes.checks.find(c => c.id === 'models')
    const modelsCheckZh = zhRes.checks.find(c => c.id === 'models')
    assert.equal(modelsCheckEn?.state, 'pass')
    assert.match(modelsCheckEn?.action ?? '', /6/)
    assert.doesNotMatch(enRes.text, CJK)
    assert.match(modelsCheckZh?.action ?? '', /6/)
    const blob = JSON.stringify([jsonRes, enRes, zhRes])
    for (const secret of [TOKEN, ...suspicious]) {
      assert.equal(blob.includes(secret), false, 'leaked filtered credential: ' + secret)
    }
  })

  // 2. Credential-only list or echoed-token-only list still fails with WRONG_SERVICE
  for (const onlySecret of [suspicious[0], 'a' + TOKEN]) {
    await withGatewayServer(() => ({ object: 'list', data: [{ id: onlySecret }] }), async port => {
      const res = await runStatus({ port, token: TOKEN, json: true })
      assert.deepEqual([res.ok, res.error, res.models.length], [false, 'WRONG_SERVICE', 0])
      assert.equal(JSON.stringify(res).includes(onlySecret), false)
    })
  }

  // 3. Structurally invalid model ID still fails with WRONG_SERVICE
  for (const badId of ['../escape', 'bad space', 'vendor//model']) {
    await withGatewayServer(() => ({
      object: 'list',
      data: [{ id: 'deepseek-v4.1-flash-1214' }, { id: badId }],
    }), async port => {
      const res = await runStatus({ port, token: TOKEN, json: true })
      assert.deepEqual([res.ok, res.error], [false, 'WRONG_SERVICE'])
    })
  }
})

test('P2-1 hardening: 0% leakage on 200+ random 43/64-char base64url and prefixed provider secrets, 100% pass on catalog + custom models', async () => {
  const safeModel = 'deepseek-v4.1-flash-1214'
  const b64u = (bytes, leadAlnum = false) => {
    for (;;) {
      const s = randomBytes(bytes).toString('base64url')
      if (!leadAlnum || /^[A-Za-z0-9]/.test(s)) return s
    }
  }
  const alnumUpper = n => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
    const raw = randomBytes(n)
    let out = ''
    for (let i = 0; i < n; i++) out += alphabet[raw[i] % alphabet.length]
    return out
  }
  const lettersOnly = n => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
    const raw = randomBytes(n)
    let out = ''
    for (let i = 0; i < n; i++) out += alphabet[raw[i] % alphabet.length]
    return out
  }
  const withManySeparators = (len, sepCount, mode = 'mixed') => {
    const chars = [...b64u(Math.ceil(len * 0.75), true).slice(0, len)]
    for (let i = 0; i < sepCount; i++) {
      const pos = 3 + i * Math.floor((len - 6) / sepCount)
      chars[pos] = mode === 'hyphen' ? '-' : mode === 'underscore' ? '_' : (i % 2 === 0 ? '-' : '_')
    }
    return chars.join('')
  }
  const lettersWithHyphens = (len, sepCount) => {
    const chars = [...lettersOnly(len)]
    for (let i = 0; i < sepCount; i++) {
      const pos = 3 + i * Math.floor((len - 6) / sepCount)
      chars[pos] = '-'
    }
    return chars.join('')
  }
  const runBatch = async ids => {
    const fetchImpl = async (_, { headers }) => headers.authorization
      ? { status: 200, text: async () => JSON.stringify({ object: 'list', data: [{ id: safeModel }, ...ids.map(id => ({ id }))] }) }
      : { status: 401, text: async () => JSON.stringify({ error: { code: 'UNAUTHORIZED' } }) }
    return runStatus({ port: 18432, token: TOKEN, json: true, fetchImpl })
  }

  // 1. 600+ random 43/64-char base64url, standard base64 (incl. slash-only without '+'), 32/64-hex, 4+ sep, and digit-free tokens
  const opaqueTokens = []
  const wrappers = ['', 'vendor/', 'key-', 'x.', 'my_']
  const b64stdValid = (bytes, { slashOnly = false, leadAlnum = false } = {}) => {
    for (;;) {
      const s = randomBytes(bytes).toString('base64').replace(/=+$/, '')
      if (s.includes('//') || s.startsWith('/') || s.endsWith('/')) continue
      if (leadAlnum && !/^[A-Za-z0-9]/.test(s)) continue
      if (slashOnly && (!s.includes('/') || s.includes('+'))) continue
      return s
    }
  }
  for (const w of wrappers) {
    for (let i = 0; i < 25; i++) {
      opaqueTokens.push(w + b64u(32, w === '')) // 43-char base64url
      opaqueTokens.push(w + b64u(48, w === '')) // 64-char base64url
    }
    for (let i = 0; i < 10; i++) {
      opaqueTokens.push(w + b64stdValid(32, { slashOnly: true, leadAlnum: w === '' })) // 43-char slash-only standard base64 (no '+')
      opaqueTokens.push(w + b64stdValid(48, { slashOnly: true, leadAlnum: w === '' })) // 64-char slash-only standard base64 (no '+')
    }
    for (let i = 0; i < 5; i++) {
      opaqueTokens.push(w + randomBytes(16).toString('hex')) // 32-hex
      opaqueTokens.push(w + randomBytes(32).toString('hex')) // 64-hex
    }
  }
  for (let i = 0; i < 20; i++) {
    opaqueTokens.push(withManySeparators(43, 5))
    opaqueTokens.push(withManySeparators(43, 5, 'hyphen'))
    opaqueTokens.push(withManySeparators(43, 5, 'underscore'))
    opaqueTokens.push('key-' + withManySeparators(43, 6))
    opaqueTokens.push('key-' + withManySeparators(43, 5, 'hyphen'))
    opaqueTokens.push('my_' + withManySeparators(64, 6))
    opaqueTokens.push('my_' + withManySeparators(64, 6, 'underscore'))
    opaqueTokens.push(lettersOnly(18) + '-' + lettersOnly(12) + '_' + lettersOnly(11)) // 43 chars, no digits
    opaqueTokens.push(lettersWithHyphens(43, 5)) // 43 chars, no digits, 5 hyphens
    opaqueTokens.push('key-' + b64stdValid(32)) // 43-char standard base64
    opaqueTokens.push('accounts/fireworks/models/' + b64stdValid(32, { slashOnly: true, leadAlnum: true })) // path-prefixed slash-only standard base64
  }
  // Structured-looking synthetic adversarial tokens (segmented random-case/all-caps/plus-bearing) must still be blocked
  opaqueTokens.push(
    'Ab12-Cd34-Ef56-Gh78-Ij90-Kl12-Mn34-Op56-Qr78',
    'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ01-2345-6789',
    'Qwen3-Coder-' + lettersOnly(24) + '-Turbo-v12',
    'accounts/fireworks/models/deepseek+v4+flash1214',
    'Qwen3-Coder-480B-A35B-Instruct-FP8-Turbo+v12',
  )
  assert.ok(opaqueTokens.length >= 600)
  const opaqueRes = await runBatch(opaqueTokens)
  assert.equal(opaqueRes.ok, true)
  assert.deepEqual(opaqueRes.models.map(m => m.id), [safeModel],
    'leaked opaque tokens: ' + JSON.stringify(opaqueRes.models.map(m => m.id).filter(id => id !== safeModel).slice(0, 5)))
  const opaqueCheck = opaqueRes.checks.find(c => c.id === 'models')
  assert.ok(opaqueCheck?.action?.includes(String(opaqueTokens.length)))

  // Bare base64url tokens starting with '-' or '_' fail validModelId -> WRONG_SERVICE with 0% leak
  for (const lead of ['-', '_']) {
    const rawDash = lead + b64u(32, true).slice(1)
    const dashRes = await runBatch([rawDash])
    assert.deepEqual([dashRes.ok, dashRes.error, dashRes.models.length], [false, 'WRONG_SERVICE', 0])
    assert.equal(JSON.stringify(dashRes).includes(rawDash), false)
  }

  // 2. Prefixed provider secrets (key-, x., my_, vendor/) must have 0% leakage
  const makeProviderSecrets = () => [
    ['g', 'l', 'p', 'a', 't', '-'].join('') + b64u(15),
    ['x', 'o', 'x', 'a', '-'].join('') + alnumUpper(10) + '-' + b64u(12),
    ['x', 'o', 'x', 'b', '-'].join('') + alnumUpper(10) + '-' + b64u(12),
    ['x', 'o', 'x', 'p', '-'].join('') + alnumUpper(10) + '-' + b64u(12),
    ['x', 'o', 'x', 'r', '-'].join('') + alnumUpper(10) + '-' + b64u(12),
    ['x', 'o', 'x', 's', '-'].join('') + alnumUpper(10) + '-' + b64u(12),
    ['A', 'K', 'I', 'A'].join('') + alnumUpper(16),
    ['A', 'S', 'I', 'A'].join('') + alnumUpper(16),
    ['A', 'I', 'z', 'a'].join('') + b64u(26),
    ['s', 'k', '-', 'a', 'n', 't', '-', 'a', 'p', 'i', '0', '3', '-'].join('') + b64u(24),
    ['g', 'h', 'p', '_'].join('') + alnumUpper(24),
    ['g', 'i', 't', 'h', 'u', 'b', '_', 'p', 'a', 't', '_'].join('') + alnumUpper(22),
    ['h', 'f', '_'].join('') + alnumUpper(20),
    ['a', 'k', '_'].join('') + alnumUpper(20),
    ['c', 'p', 'k', '_'].join('') + b64u(18),
    ['o', 'c', '_', 's', 'k', '_'].join('') + b64u(12),
    ['e', 'y', 'J', 'h', 'b', 'G', 'c', 'i', 'O', 'i', 'J', 'I', 'U', 'z', 'I', '1', 'N', 'i', 'J', '9', '.'].join('') + b64u(16),
  ]
  const prefixedSecrets = [
    'ak-' + alnumUpper(16),
    'vendor/ak-' + alnumUpper(16),
    'x.ak-' + alnumUpper(16),
  ]
  for (const prefix of ['', 'vendor/', 'key-', 'x.', 'my_']) {
    for (const secret of makeProviderSecrets()) prefixedSecrets.push(prefix + secret)
  }
  const secretRes = await runBatch(prefixedSecrets)
  assert.equal(secretRes.ok, true)
  assert.deepEqual(secretRes.models.map(m => m.id), [safeModel],
    'leaked prefixed provider secrets: ' + JSON.stringify(secretRes.models.map(m => m.id).filter(id => id !== safeModel)))

  // 3. All 69 built-in catalog models + legitimate mixed-case, path-based, 43/44+ char, and -hf-/-ak- custom models must 100% pass
  const profiles = Object.values(catalogMod).find(Array.isArray) ?? []
  const catalogIds = [...new Set(profiles.flatMap(p => p.supportedModelIds ?? []))].filter(isModelId)
  assert.equal(catalogIds.length, 69)
  const customValid = [
    'Qwen3-Coder-480B-A35B-Instruct-FP8-Turbo-v12',
    'GLM-5-Air-Preview-0101-AWQ-INT4-Long-128K-v2',
    'Meta-Llama-3.1-405B-Instruct-FP8-Turbo-Preview',
    'Meta-Llama-3-405B-Instruct-FP8-Turbo-Preview',
    'Meta-Llama-3.1-405B-Instruct-FP8-Turbo-Preview-128K-v2',
    'DeepSeek-R1-Distill-Qwen-32B-Instruct-FP8-Turbo',
    'accounts/fireworks/models/deepseekv4flash1214',
    'accounts/fireworks/models/Qwen3-Coder-480B-A35B-Instruct-FP8-Turbo-v12',
    'projects/myproject/locations/us/publishers/google/models/gemini25flash',
    'qwen3-coder-480b-a35b-instruct-turbo-preview',
    'vendor/qwen3-coder-480b-a35b-instruct-turbo-preview',
    'custom-43-char-model-name-with-hyphens-v100',
    'my-hf-mirror-model',
    'team-ak-internal-model',
    'vendor/my-hf-ak-custom-model',
    'my-asia-east-model',
    'my_org/custom_long_model_name_with_44_characters_v2',
    'my_org/Custom_Long_Model_Name_With_44_Characters_v2',
  ]
  const allValid = [...new Set([...catalogIds, ...customValid])]
  const fetchValid = async (_, { headers }) => headers.authorization
    ? { status: 200, text: async () => JSON.stringify({ object: 'list', data: allValid.map(id => ({ id })) }) }
    : { status: 401, text: async () => JSON.stringify({ error: { code: 'UNAUTHORIZED' } }) }
  const validRes = await runStatus({ port: 18432, token: TOKEN, json: true, fetchImpl: fetchValid })
  assert.equal(validRes.ok, true)
  assert.equal(validRes.models.length, allValid.length)
  assert.deepEqual(validRes.models.map(m => m.id), allValid)
  assert.equal(validRes.checks.find(c => c.id === 'models')?.action, undefined)
})

test('0918 Track 2: status accepts mixed-case long hyphen/underscore models and slash paths while still filtering slash-only standard base64', async () => {
  const mixedAndPathModels = [
    'Qwen3-Coder-480B-A35B-Instruct-FP8-Turbo-v12',
    'GLM-5-Air-Preview-0101-AWQ-INT4-Long-128K-v2',
    'Meta-Llama-3.1-405B-Instruct-FP8-Turbo-Preview',
    'Meta-Llama-3-405B-Instruct-FP8-Turbo-Preview',
    'accounts/fireworks/models/deepseekv4flash1214',
    'my_org/Custom_Long_Model_Name_With_44_Characters_v2',
  ]
  const slashOnlyB64 = bytes => {
    for (;;) {
      const s = randomBytes(bytes).toString('base64').replace(/=+$/, '')
      if (!s.includes('//') && !s.startsWith('/') && !s.endsWith('/') && s.includes('/') && !s.includes('+')) return s
    }
  }
  const hiddenSecrets = [
    slashOnlyB64(32),
    'vendor/' + slashOnlyB64(32),
    'key-' + slashOnlyB64(48),
  ]

  // 1. Clean list of mixed-case long models and path models passes with probeWires in JSON, EN and ZH
  await withGatewayServer(() => ({
    object: 'list',
    data: mixedAndPathModels.map(id => ({
      id, object: 'model', context_window: 128000, max_output_tokens: 8192,
      capabilities: { wires: ['chat', 'messages'] },
    })),
  }), async port => {
    const jsonRes = await runStatus({ port, token: TOKEN, json: true, probeWires: true })
    assert.equal(jsonRes.ok, true)
    assert.deepEqual(jsonRes.models.map(m => m.id), mixedAndPathModels)
    assert.equal(jsonRes.checks.find(c => c.id === 'models')?.action, undefined)
    assert.ok(jsonRes.checks.every(c => c.state === 'pass'))

    const enRes = await runStatus({ port, token: TOKEN, lang: 'en' })
    const zhRes = await runStatus({ port, token: TOKEN, lang: 'zh' })
    assert.equal(enRes.ok, true)
    assert.equal(zhRes.ok, true)
    assert.doesNotMatch(enRes.text, CJK)
    for (const id of mixedAndPathModels) {
      assert.ok(enRes.text.includes(id), 'EN missing ' + id)
      assert.ok(zhRes.text.includes(id), 'ZH missing ' + id)
    }
  })

  // 2. Mixed with slash-only standard base64 tokens -> legitimate models survive, secrets filtered and never echoed
  await withGatewayServer(() => ({
    object: 'list',
    data: [...mixedAndPathModels, ...hiddenSecrets].map(id => ({ id, object: 'model' })),
  }), async port => {
    const jsonRes = await runStatus({ port, token: TOKEN, json: true })
    const enRes = await runStatus({ port, token: TOKEN, lang: 'en' })
    const zhRes = await runStatus({ port, token: TOKEN, lang: 'zh' })
    assert.equal(jsonRes.ok, true)
    assert.deepEqual(jsonRes.models.map(m => m.id), mixedAndPathModels)
    assert.match(enRes.checks.find(c => c.id === 'models')?.action ?? '', /3/)
    assert.match(zhRes.checks.find(c => c.id === 'models')?.action ?? '', /3/)
    const blob = JSON.stringify([jsonRes, enRes, zhRes])
    for (const secret of hiddenSecrets) assert.equal(blob.includes(secret), false, 'leaked slash-only b64: ' + secret)
  })

  // 3. Slash-only standard base64 alone still fails with WRONG_SERVICE and never leaks
  for (const onlySecret of hiddenSecrets) {
    await withGatewayServer(() => ({ object: 'list', data: [{ id: onlySecret }] }), async port => {
      const res = await runStatus({ port, token: TOKEN, json: true })
      assert.deepEqual([res.ok, res.error, res.models.length], [false, 'WRONG_SERVICE', 0])
      assert.equal(JSON.stringify(res).includes(onlySecret), false)
    })
  }
})

test('P2-6: scan and doctor-skip-policy agree on UTF-16 LE (FF FE) and UTF-16 BE (FE FF) configs', async () => {
  // Direct BOM detection & decoding edge cases (UTF-16 LE, UTF-16 BE, UTF-8 + BOM, odd-byte BE)
  assert.equal(detectUtf16Bom(encodeUtf16('abc', 'le')), 'utf16le')
  assert.equal(detectUtf16Bom(encodeUtf16('abc', 'be')), 'utf16be')
  assert.equal(detectUtf16Bom(Buffer.from('\uFEFFabc', 'utf8')), null)
  assert.equal(decodeConfigBytes(encodeUtf16('smart_flash', 'le')), 'smart_flash')
  assert.equal(decodeConfigBytes(encodeUtf16('smart_flash', 'be')), 'smart_flash')
  assert.equal(decodeConfigBytes(Buffer.concat([encodeUtf16('ok', 'be'), Buffer.from([0x00])])), 'ok')
  assert.equal(decodeConfigBytes(Buffer.from('\uFEFFhello', 'utf8')), 'hello')

  for (const endian of ['le', 'be']) {
    const home = makeTemp(`sf-p2-6-${endian}-`)
    try {
      // 1. Codex config with Smart Flash marker -> scan sees configured; doctor sees mention (not skipped as CONFIG_MISSING)
      const sfToml = '[model_providers.smart_flash]\r\nname = "Smart Flash"\r\nbase_url = "http://127.0.0.1:18432/v1"\r\n'
      const sfBytes = encodeUtf16(sfToml, endian)
      put(join(home, '.codex', 'config.toml'), sfBytes)

      const scanSf = runScan({ home, env: {}, pathEntries: [], json: true })
      const codexSf = scanSf.harnesses.find(h => h.id === 'codex-cli')
      assert.equal(codexSf?.status, 'configured', `codex UTF-16 ${endian} should be configured`)
      assert.equal(codexSf?.nextCommand, 'smart-flash doctor codex-cli --offline', `codex UTF-16 ${endian} nextCommand`)
      assert.equal(mentionsSmartFlash(sfBytes, 'codex-cli'), true, `mentionsSmartFlash UTF-16 ${endian}`)

      const docSf = await runCli(['doctor', '--offline', '--json'], {
        homedir: home, env: { SMART_FLASH_TOKEN: TOKEN }, pathEntries: [],
      })
      const docCodexSf = docSf.checks.find(c => c.id === 'codex-cli')
      assert.deepEqual([docCodexSf?.state, docCodexSf?.code], ['fail', 'CONFIG_INVALID'])

      // 2. Codex config WITHOUT Smart Flash marker -> scan sees detected-unconfigured; doctor skips as CONFIG_MISSING
      const plainBytes = encodeUtf16('model = "other"\r\n', endian)
      put(join(home, '.codex', 'config.toml'), plainBytes)
      const scanPlain = runScan({ home, env: {}, pathEntries: [], json: true })
      assert.equal(scanPlain.harnesses.find(h => h.id === 'codex-cli')?.status, 'detected-unconfigured')
      assert.equal(mentionsSmartFlash(plainBytes, 'codex-cli'), false)
      const docPlain = await runCli(['doctor', '--offline', '--json'], {
        homedir: home, env: { SMART_FLASH_TOKEN: TOKEN }, pathEntries: [],
      })
      const docCodexPlain = docPlain.checks.find(c => c.id === 'codex-cli')
      assert.deepEqual([docCodexPlain?.state, docCodexPlain?.code], ['skip', 'CONFIG_MISSING'])

      // 3. Structured nullclaw & aider + Bridge .claude.json in UTF-16 LE / BE
      const ncSfBytes = encodeUtf16(JSON.stringify({ models: { providers: { anthropic: { base_url: 'http://127.0.0.1:18432' } } } }), endian)
      put(join(home, '.nullclaw', 'config.json'), ncSfBytes)
      assert.equal(mentionsSmartFlash(ncSfBytes, 'nullclaw', 18432), true, `nullclaw mentionsSmartFlash UTF-16 ${endian}`)
      assert.equal(runScan({ home, env: {}, pathEntries: [], json: true }).harnesses.find(h => h.id === 'nullclaw')?.status, 'configured')

      const ncUserBytes = encodeUtf16(JSON.stringify({ models: { providers: { anthropic: { base_url: 'http://127.0.0.1:18432', api_key: 'TEST_ONLY_user_proxy' } } } }), endian)
      put(join(home, '.nullclaw', 'config.json'), ncUserBytes)
      assert.equal(mentionsSmartFlash(ncUserBytes, 'nullclaw', 18432), false, `nullclaw user proxy UTF-16 ${endian}`)
      assert.equal(runScan({ home, env: {}, pathEntries: [], json: true }).harnesses.find(h => h.id === 'nullclaw')?.status, 'detected-unconfigured')

      const aiderBytes = encodeUtf16('- name: "openai/deepseek-v4.1-flash-1214"\r\n  extra_params:\r\n    api_base: "http://127.0.0.1:18432/v1"\r\n', endian)
      put(join(home, '.aider.model.settings.yml'), aiderBytes)
      assert.equal(mentionsSmartFlash(aiderBytes, 'aider'), true, `aider mentionsSmartFlash UTF-16 ${endian}`)
      assert.equal(runScan({ home, env: {}, pathEntries: [], json: true }).harnesses.find(h => h.id === 'aider')?.status, 'configured')

      const claudeBridgeBytes = encodeUtf16(JSON.stringify({ mcpServers: { dsh_bridge: { command: 'node' } } }), endian)
      put(join(home, '.claude.json'), claudeBridgeBytes)
      assert.equal(runScan({ home, env: {}, pathEntries: [], json: true }).harnesses.find(h => h.id === 'claude-code')?.bridgeDetected, true)

      // 4. Chunk-boundary split across 64 KiB in UTF-16 LE / BE (including odd-byte tail on BE)
      const padChars = 32766 // 65532 bytes + 2-byte BOM = 65534 bytes, splitting smart_flash across 65536
      const splitBytes = encodeUtf16(' '.repeat(padChars) + 'smart_flash\r\n', endian)
      const withOddTail = endian === 'be' ? Buffer.concat([splitBytes, Buffer.from([0x00])]) : splitBytes
      put(join(home, '.codex', 'config.toml'), withOddTail)
      assert.equal(runScan({ home, env: {}, pathEntries: [], json: true }).harnesses.find(h => h.id === 'codex-cli')?.status, 'configured')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('P2-4: frozen v1 doctor --offline contract stays intact while docs explain token + config behavior', async () => {
  const home = makeTemp('sf-p2-4-')
  try {
    const deps = { homedir: home, env: { SMART_FLASH_TOKEN: TOKEN }, pathEntries: [] }
    const initRes = await runCli(['init', 'codex-cli', '--write', '--json'], deps)
    assert.equal(initRes.ok, true)

    // Missing token under --offline preserves exit-1 / TOKEN_MISSING while still reporting config check pass
    const noTok = await runCli(['doctor', 'codex-cli', '--offline', '--json'], { homedir: home, env: {}, pathEntries: [] })
    assert.deepEqual([noTok.ok, noTok.error], [false, 'TOKEN_MISSING'])
    assert.deepEqual(noTok.checks.map(c => [c.id, c.state, c.code]), [
      ['token', 'fail', 'TOKEN_MISSING'],
      ['network', 'skip', 'OFFLINE'],
      ['codex-cli', 'pass', 'OK'],
    ])

    // Valid token succeeds offline; malformed token still fails with TOKEN_INVALID
    const okTok = await runCli(['doctor', 'codex-cli', '--offline', '--json'], deps)
    assert.equal(okTok.ok, true)
    const badTok = await runCli(['doctor', 'codex-cli', '--offline', '--json'], {
      homedir: home, env: { SMART_FLASH_TOKEN: 'TEST_ONLY_malformed' }, pathEntries: [],
    })
    assert.deepEqual([badTok.ok, badTok.error], [false, 'TOKEN_INVALID'])

    const enDoc = sectionOf(readFileSync(new URL('docs/CLI-REFERENCE.md', ROOT), 'utf8'), 'doctor')
    const zhDoc = sectionOf(readFileSync(new URL('docs/CLI-REFERENCE.zh-CN.md', ROOT), 'utf8'), 'doctor')
    assert.match(enDoc, /127\.0\.0\.1/)
    assert.match(enDoc, /SMART_FLASH_TOKEN/)
    assert.match(enDoc, /TOKEN_MISSING/)
    assert.match(zhDoc, /127\.0\.0\.1/)
    assert.match(zhDoc, /SMART_FLASH_TOKEN/)
    assert.match(zhDoc, /TOKEN_MISSING/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('P2-7: EN and ZH CLI-REFERENCE scan docs accurately describe read-only config and marker checks', () => {
  const enScan = sectionOf(readFileSync(new URL('docs/CLI-REFERENCE.md', ROOT), 'utf8'), 'scan')
  const zhScan = sectionOf(readFileSync(new URL('docs/CLI-REFERENCE.zh-CN.md', ROOT), 'utf8'), 'scan')
  assert.doesNotMatch(enScan, /Only checks whether files exist/i)
  assert.match(enScan, /read-only/i)
  assert.match(enScan, /config/i)
  assert.match(enScan, /marker/i)
  assert.doesNotMatch(zhScan, /只看文件在不在/)
  assert.match(zhScan, /只读/)
  assert.match(zhScan, /配置/)
  assert.match(zhScan, /标记/)
})

test('P2-5 Option A: caps keeps rejecting outside-$HOME DSH_HOME and clarifies reason in error text and docs', () => {
  const tmp = makeTemp('sf-p2-5-')
  try {
    const home = join(tmp, 'home'), outsideDsh = join(tmp, 'outside-dsh')
    mkdirSync(home, { recursive: true })
    mkdirSync(outsideDsh, { recursive: true })
    const env = { HOME: home, USERPROFILE: home, DSH_HOME: outsideDsh }

    const en = runCaps({ action: 'list', home, env, lang: 'en' })
    const zh = runCaps({ action: 'list', home, env, lang: 'zh' })
    const setRes = runCaps({ action: 'set', client: 'codex-cli', maxConcurrent: 2, home, env, lang: 'en' })
    assert.deepEqual([en.ok, en.error, zh.ok, zh.error, setRes.ok, setRes.error],
      [false, 'CONFIG_UNSAFE', false, 'CONFIG_UNSAFE', false, 'CONFIG_UNSAFE'])
    assert.equal(existsSync(join(outsideDsh, 'state')), false)
    assert.doesNotMatch(en.text, CJK)
    assert.match(en.text, /DSH_HOME/)
    assert.match(en.text, /\$HOME/)
    assert.match(zh.text, /DSH_HOME/)
    assert.match(zh.text, /\$HOME/)

    const enCaps = sectionOf(readFileSync(new URL('docs/CLI-REFERENCE.md', ROOT), 'utf8'), 'caps')
    const zhCaps = sectionOf(readFileSync(new URL('docs/CLI-REFERENCE.zh-CN.md', ROOT), 'utf8'), 'caps')
    assert.match(enCaps, /DSH_HOME/)
    assert.match(enCaps, /CONFIG_UNSAFE/)
    assert.match(zhCaps, /DSH_HOME/)
    assert.match(zhCaps, /CONFIG_UNSAFE/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
