#!/usr/bin/env node
// Local release probes. The export check uses the project's TypeScript parser, offline.
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { request } from 'node:http'
import { dirname, join, resolve, win32 } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
const MODEL = 'deepseek-v4.1-flash-1214', WIRES = ['chat', 'responses', 'messages', 'gemini']
const loadAll = (repo, base, files) => Promise.all(files.map(f => import(pathToFileURL(join(repo, base + f)).href)))
const parseSse = (mk, raw) => { const p = mk(); return [...p.push(raw), ...p.flush()].filter(f => !f.heartbeat) }
const winEnv = home => ({ HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'), XDG_CONFIG_HOME: join(home, '.config'), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) })
const mkLink = (link, target) => {
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
}
const withTmp = async fn => {
  const dir = mkdtempSync(join(tmpdir(), 'sf-l1-'))
  try { return await fn(dir) } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }) }
}
const snapTree = (root, rel = '') => readdirSync(join(root, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(e => {
  const sub = rel ? `${rel}/${e.name}` : e.name, full = join(root, sub)
  return e.isDirectory() ? [[sub, 'd'], ...snapTree(root, sub)] : [[sub, statSync(full).size, Math.trunc(statSync(full).mtimeMs)]]
})

async function p1CjkDrain(repo) {
  const [chat, responses, messages, gemini, { createSseParser }, { createGateway, createFullGatewayOptions }, { chatEvents }] =
    await loadAll(repo, 'subscription/', ['harness/openai-chat.mjs', 'harness/openai-responses.mjs', 'harness/anthropic-messages.mjs', 'harness/gemini-generate.mjs', 'harness/sse.mjs', 'harness/gateway-server.mjs', 'gateway-events.ts'])
  const piece = '中文测试🚀𠮷野家한글🧪👩‍💻慢速读取不能丢字。', count = 2850, expected = piece.repeat(count)
  assert.ok(Buffer.byteLength(expected) >= 205 * 1024, 'payload < 205 KB UTF-8')
  const engine = { async *run(turn) {
    yield { kind: 'start', id: 'l1_' + turn.wire }; yield { kind: 'open', index: 0, block: { kind: 'text', value: '' } }
    for (let i = 0; i < count; i++) yield { kind: 'delta', index: 0, field: 'text', data: piece }
    yield { kind: 'close', index: 0 }; yield { kind: 'finish', reason: 'stop' }
  } }
  const gw = await createGateway(engine, createFullGatewayOptions({ chat, responses, messages, gemini },
    { listModels: () => [{ id: MODEL, capabilities: { wires: WIRES, toolWires: WIRES, streaming: true } }] }))
  const spec = {
    chat: ['/v1/chat/completions', { model: MODEL, stream: true, messages: [{ role: 'user', content: 'go' }] }, f => f.choices?.[0]?.delta?.content ?? '', f => f.choices?.[0]?.finish_reason === 'stop'],
    responses: ['/v1/responses', { model: MODEL, stream: true, input: 'go' }, f => f.type === 'response.output_text.delta' ? f.delta : '', f => f.type === 'response.completed'],
    messages: ['/v1/messages', { model: MODEL, stream: true, max_tokens: 1024, messages: [{ role: 'user', content: 'go' }] }, f => f.delta?.text ?? '', f => f.type === 'message_stop'],
    gemini: [`/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`, { contents: [{ role: 'user', parts: [{ text: 'go' }] }] }, f => (f.candidates?.[0]?.content?.parts ?? []).map(p => p.text ?? '').join(''), f => f.candidates?.[0]?.finishReason === 'STOP'],
  }
  const slowRead = (wire, tok) => new Promise((done, reject) => {
    const [path, body] = spec[wire], chunks = []; let status = 0, unread = 48 * 1024, pauses = 0, settled = false
    const headers = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', [wire === 'gemini' ? 'x-goog-api-key' : 'authorization']: (wire === 'gemini' ? '' : 'Bearer ') + tok }
    const req = request({ host: '127.0.0.1', port: gw.port, path, method: 'POST', agent: false, headers })
    const finish = end => { if (settled) return; settled = true; clearTimeout(watch); req.destroy(); done({ wire, status, end, pauses, raw: Buffer.concat(chunks) }) }
    const watch = setTimeout(() => finish('stalled'), 1600)
    req.once('error', e => !settled && reject(e)).once('response', res => { status = res.statusCode
      res.on('data', async chunk => { watch.refresh(); chunks.push(chunk); if ((unread -= chunk.length) > 0) return
        unread = 48 * 1024; pauses++; res.pause(); await delay(4); watch.refresh(); res.resume() }).once('end', () => finish('complete')).once('error', () => finish('broken'))
    }).end(JSON.stringify(body))
  })
  let results; try { results = await Promise.all(WIRES.map(w => slowRead(w, gw.issueToken('l1-' + w)))) } finally { await gw.close({ timeoutMs: 250 }) }
  const stalled = results.filter(r => r.end !== 'complete').map(r => `${r.wire}:${r.end}`)
  assert.equal(stalled.length, 0, 'Node 24 UTF-8 drain deadlock: ' + stalled.join(', '))
  for (const r of results) {
    assert.ok(r.status === 200 && r.pauses >= 3, r.wire)
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(r.raw); assert.equal(raw.includes('\uFFFD'), false, r.wire + ' U+FFFD')
    const frames = parseSse(createSseParser, raw).filter(f => f.data !== '[DONE]').map(f => JSON.parse(f.data)), [, , textOf, endOf] = spec[r.wire]
    assert.ok(frames.map(textOf).join('') === expected && frames.some(endOf), r.wire + ' stream mismatch')
  }
  const sse = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\r\n\r\n`
  const collect = async (raw, wire = 'chat') => { const b = Buffer.from(raw, 'utf8'), evs = []; async function* chunks() { for (let i = 0; i < b.length; i += 17) yield b.subarray(i, i + 17) }; for await (const ev of chatEvents(chunks(), wire, 'l1_ev')) evs.push(ev); return evs }
  assert.equal((await collect('data:\r\n\r\n' + sse({ content: 'ok' }) + 'data:   \r\n\r\n' + sse({ content: '!' }, 'stop') + 'data: [DONE]\r\n\r\n')).filter(e => e.kind === 'delta').map(e => e.data).join(''), 'ok!')
  await assert.rejects(() => collect('data: {bad\r\n\r\ndata: [DONE]\r\n\r\n'), /INVALID_UPSTREAM_STREAM/)
  const cut = sse({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'fn', arguments: '{"a":' } }] }, 'length') + 'data: [DONE]\r\n\r\n'
  assert.equal(chat.aggregateChatCompletion(await collect(cut, 'chat'), { model: MODEL }).choices[0].finish_reason, 'length')
  assert.equal(responses.aggregateResponsesResponse(await collect(cut, 'responses'), { model: MODEL }).status, 'incomplete')
  const msgAgg = messages.aggregateMessagesResponse(await collect(cut, 'messages'), { model: MODEL }); assert.deepEqual([msgAgg.stop_reason, msgAgg.content[0].input], ['max_tokens', {}])
  assert.equal(gemini.aggregateGeminiResponse(await collect(cut, 'gemini'), { model: MODEL }).candidates[0].finishReason, 'MAX_TOKENS')
  await assert.rejects(() => collect(cut.replace('"length"', '"tool_calls"'), 'chat'), /INVALID_UPSTREAM_STREAM/)
}

async function p2Inv05Boundary(repo) {
  const [{ CATALOG_PROFILES_0615, getCatalogProfile, resolveProfileBinding }, { gatewayProduct, gatewayQuota },
    { QUOTA_TARGETS, approvedTarget, targetScope }, { parseCommandCode }, { Lines, OFFICIAL_ROUTE }, { createChannelRegistry }, { createGatewayRoutes }] =
    await loadAll(repo, 'subscription/', ['profiles/catalog-0615.mjs', 'profiles/gateway-policy.ts', 'quota-adapters/http.mjs', 'quota-adapters/command-code.mjs', 'lines.ts', 'channels.ts', 'gateway-routes.ts'])
  for (const id of ['kimi-code-plan-cn', 'kimi-code-plan-global', 'minimax-m-plan-cn', 'minimax-m-plan-global', 'bailian-coding-plan', 'bailian-coding-cn', 'volcengine-ark-coding', 'command-code', 'deepseek-official'])
    assert.ok(getCatalogProfile(id), 'missing catalog profile ' + id)
  const payg = ['https://api.moonshot.cn/v1', 'https://api.moonshot.ai/v1', 'https://api.kimi.com/coding', 'https://api-us.minimax.io/v1', 'https://api.minimax.io/anthropic', 'https://open.bigmodel.cn/api/paas/v4', 'https://api.z.ai/api/paas/v4', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'https://ark.cn-beijing.volces.com/api/v3', 'https://opencode.ai/zen/v1', 'https://api.stepfun.com/v1', 'https://api.stepfun.ai/v1', 'https://tokenhub.tencentmaas.com/v1', 'https://tokenhub-intl.tencentmaas.com/plan/v3', 'https://api.lkeap.cloud.tencent.com/coding/v3', 'https://api.venice.ai/v1', 'https://venice.ai/api/v1', 'https://zenmux.ai/api/anthropic', 'https://qianfan.baidubce.com/v2', 'https://api.baiduqianfan.ai/v2/tokenplan/team']
  const allowedGw = new Set(['opencode-go', 'ollama-cloud', 'nanogpt-subscription', 'mimo-cn-personal', 'mimo-sgp', 'mimo-ams', 'stepfun-step-plan-cn', 'stepfun-step-plan-global', 'chutes-subscription', 'venice-subscription', 'minimax-m-plan-cn', 'minimax-m-plan-global', 'tencent-tokenhub-personal', 'qwen-token-plan-individual', 'qwen-token-plan-individual-cn', 'baidu-qianfan-token-personal', 'zenmux-builder'])
  const now = Date.now(), end = now + 86400000, endIso = new Date(end).toISOString(), allBases = [...new Set(CATALOG_PROFILES_0615.flatMap(p => p.exactBases))]
  const healthy = { eligible: true, checkedAt: now, windows: ['rolling', 'weekly', 'monthly'].map(key => ({ key, status: 'ok', percent: 25, resetsAt: endIso })) }
  for (const p of CATALOG_PROFILES_0615) {
    const base = p.exactBases[0], model = p.supportedModelIds[0], pid = p.defaultProvider, foreign = allBases.filter(b => !p.exactBases.includes(b))
    assert.equal(resolveProfileBinding({ providerId: pid, api: p.api, model, baseURL: base }).ok, true, p.id)
    for (const bad of [...payg, ...foreign, base + '?x', base + '/..', base.replace('https:', 'http:')])
      assert.equal(resolveProfileBinding({ providerId: pid, api: p.api, model, baseURL: bad }).ok, false, `${p.id} accepted ${bad}`)
    if (p.quota !== 'none' && QUOTA_TARGETS[p.quota]) {
      const [op, ep] = Object.entries(targetScope(QUOTA_TARGETS[p.quota], p.variant).endpoints)[0]
      assert.equal(approvedTarget({ adapterId: p.quota, variant: p.variant, baseURL: base }, op), ep, p.id + ' endpoint')
      for (const f of [...payg.slice(0, 4), ...foreign]) assert.equal(approvedTarget({ adapterId: p.quota, variant: p.variant, baseURL: f }, op), undefined, `${p.id} quota ${f}`)
    }
    const route = ({ go: 'go', ollama: 'ollama', deepseek: OFFICIAL_ROUTE })[p.quota] ?? p.id
    assert.equal(Boolean(gatewayProduct(route)), allowedGw.has(p.id), 'gatewayProduct ' + route)
    if (p.billingBoundary === 'requires-proof' || p.id === 'command-code') assert.equal(gatewayQuota(p, healthy, true, now), false, 'gatewayQuota ' + p.id)
  }
  assert.deepEqual([gatewayProduct('official'), gatewayProduct('deepseek-official')], [undefined, undefined])
  const plan = { status: 'active', currentPeriodStart: now, currentPeriodEnd: end }
  const ccCancel = parseCommandCode({ credits: { monthlyCredits: 10, monthlyAllowance: 20 } }, { ...plan, status: 'cancelled' }, {}, now)
  const ccExhaust = parseCommandCode({ credits: { monthlyCredits: 10 }, windowLimits: { weekly: { exceeded: true, used: 10, cap: 10 } } }, plan, {}, now)
  assert.deepEqual([ccCancel.eligible, ccExhaust.eligible], [false, false], 'Command Code boundary')
  for (const [id, meter, paid] of [['kimi-code-plan-cn', healthy], ['kimi-code-plan-global', healthy], ['minimax-m-plan-cn', healthy], ['minimax-m-plan-global', healthy], ['tencent-tokenhub-personal', healthy], ['qwen-token-plan-individual', healthy], ['qwen-token-plan-individual-cn', healthy], ['baidu-qianfan-token-personal', healthy], ['zenmux-builder', healthy], ['stepfun-step-plan-global', healthy], ['chutes-subscription', healthy], ['venice-subscription', healthy], ['bailian-coding-plan', healthy], ['volcengine-ark-coding', healthy], ['volcengine-ark-agent', healthy], ['nanogpt-subscription', healthy], ['deepseek-official', healthy, true], ['command-code', ccCancel], ['command-code', ccExhaust]]) {
    const p = getCatalogProfile(id), route = id === 'deepseek-official' ? OFFICIAL_ROUTE : id, baseURL = p.exactBases[0], model = p.supportedModelIds[0], provider = p.defaultProvider
    const ep = { route, id: 's1', group: 'g1', limit: 1, enabled: true, paidApproved: Boolean(paid), providerRef: provider }, target = { route, baseURL, model, provider, ref: provider }
    const profile = { api: p.api, baseURL, models: [{ id: model }], apiKeyEnv: 'FIXTURE' }, store = { read: () => ({ revision: 1, endpoints: [ep], groups: [{ id: 'g1', route, limit: 1, label: 'g1' }] }) }
    const builtins = createChannelRegistry(() => ({ [provider]: profile }), () => [{ ...ep, baseURL }])
    const registry = { ...builtins, get: k => builtins.get(k) ?? (k === route && k !== 'official' ? { ...p, catalog: p, billing: 'unknown' } : undefined) }
    const lines = new Lines({ store, registry, target: () => target, check: async () => ({ ...target, account: 'g1', checkedAt: now, ...meter }) })
    try {
      lines.trackBindings(() => [{ ...target, id: 's1', ref: 'FIXTURE', url: baseURL }]); await lines.refresh()
      const alt = p.flash1214Ids.includes(model) ? undefined : model, release = lines.requireSubscription('t3-l1')
      const routes = createGatewayRoutes({ lines, registry, store, profileOf: () => ({ profile, target }), otherModels: () => alt ? [{ id: alt }] : [],
        resolveCredential: async () => ({ value: 'offline-fixture' }), current: () => true, getProviderSeq: () => 1 }, new Map(), () => {})
      const accept = await routes.confirm()
      accept(() => {})
      assert.equal(routes.rows().some(r => r.eligible), false, 'gateway eligible:true for ' + id)
      await assert.rejects(() => lines.acquire('t3-l1', new AbortController().signal, undefined, undefined, { model: alt, until: now }), { code: 'SMART_FLASH_LIVE_NO_ROUTE' }); release()
    } finally { lines.dispose() }
  }
}

async function p3RollbackStorage(repo) {
  const [{ LocalEndpointStore }, { openGrants }, { openClientCapsStore }] = await loadAll(repo, '', ['src/endpoint-store.ts', 'subscription/gateway-grants.ts', 'subscription/gateway-client-caps-store.mjs'])
  await withTmp(dir => {
    const dbPath = join(dir, 'endpoints.sqlite'), gwDir = join(dir, 'gateway'); mkdirSync(gwDir, { recursive: true, mode: 0o700 })
    const defs = [['east', 'go', 3], ['west', 'go', 5], ['cloud', 'ollama', 4], ['legacy', 'official', 1], ['ark', 'volcengine-ark-coding', 6], ['bail', 'bailian-coding-plan', 7], ['cmd', 'command-code', 2], ['api', 'deepseek-api', 9]]
    const groups = defs.map(([id, route, limit]) => ({ id, route, label: id, limit, limitSource: 'user' }))
    const endpoints = groups.map(g => ({ ...g, group: g.id, enabled: g.id !== 'legacy', ...(g.id !== 'legacy' && { providerRef: g.id }), ...(g.route === 'deepseek-api' && { paidApproved: true }) }))
    const full = { revision: 13, groups, endpoints }, base = { revision: 13, groups: groups.slice(0, 4), endpoints: endpoints.slice(0, 4) }, db = new DatabaseSync(dbPath)
    try { for (const [t, plan] of [['endpoint_config', base], ['endpoint_config_v2', full]]) { db.exec(`CREATE TABLE ${t} (singleton INTEGER PRIMARY KEY CHECK(singleton=1), rev INTEGER NOT NULL CHECK(rev>=0), body TEXT NOT NULL) STRICT`); db.prepare(`INSERT INTO ${t} VALUES(1,13,?)`).run(JSON.stringify(plan, (k, v) => plan === base && k === 'limitSource' ? undefined : v)) } } finally { db.close() }
    const s1 = new LocalEndpointStore(dbPath); try { assert.deepEqual([s1.unreadable, s1.read().endpoints.length], [false, 8]) } finally { s1.close() }
    const readV2 = () => { const r = new DatabaseSync(dbPath, { readOnly: true }); try { return [r.prepare('SELECT rev, body FROM endpoint_config_v2 WHERE singleton=1').get(), r.prepare('SELECT count(*) AS n FROM endpoint_config_kept').get().n, r.prepare('PRAGMA integrity_check').get().integrity_check] } finally { r.close() } }
    const before = readV2(), clients = ['claude-code', 'codex-cli', 'opencode', 'pi', 'hermes'], issued = []; let revoked; const g1 = openGrants(gwDir)
    try {
      for (const [i, h] of clients.entries()) issued.push(g1.create({ harnessId: h, model: MODEL, wire: ['anthropic-messages', 'openai-responses'][i] ?? 'openai-chat' }, id => g1.issuer.issue(id)))
      revoked = g1.create({ harnessId: 'pi', model: MODEL, wire: 'openai-chat' }, id => g1.issuer.issue(id)); assert.equal(g1.issuer.revoke(revoked.clientId), true)
    } finally { g1.issuer.close() }
    const rawClients = readFileSync(join(gwDir, 'clients.json'), 'utf8'); for (const g of [...issued, revoked]) assert.equal(rawClients.includes(g.token), false, 'plaintext token in clients.json')
    const caps = openClientCapsStore(dir); caps.setClientCap('opencode', { maxConcurrent: 2 }); caps.setClientCap('hermes', { maxPerWindow: 60 })
    const capsFile = join(gwDir, 'client-caps.v1.json'); assert.ok(existsSync(capsFile) && openClientCapsStore(dir).capFor('opencode')?.maxConcurrent === 2)
    assert.deepEqual(readV2(), before, 'client-caps.v1.json mutated SQLite endpoint_config_v2'); assert.deepEqual([before[1], before[2]], [0, 'ok']); rmSync(capsFile)
    const s2 = new LocalEndpointStore(dbPath), g2 = openGrants(gwDir)
    try { assert.deepEqual([s2.unreadable, s2.read().endpoints.length], [false, 8]); for (const { clientId, token } of issued) assert.equal(g2.issuer.verify('Bearer ' + token), clientId); assert.equal(g2.issuer.verify('Bearer ' + revoked.token), undefined) }
    finally { s2.close(); g2.issuer.close() }
  })
}

async function p4CliSafety(repo) {
  const [{ init }, { registry }, { configTarget }, { runScan }, { buildDiagBundle }, { assertDiagClean }] = await loadAll(repo, 'scripts/cli/', ['init.mjs', 'registry.mjs', 'config-targets.mjs', 'scan-cmd.mjs', 'diag-bundle.mjs', 'diag-redact.mjs'])
  await withTmp(async dir => {
    const home = join(dir, 'User Home'), out = join(dir, 'outside'), secret = 'sk-' + 'proj-' + 'fakeL1Tok1234567890abcdef', gwTok = 'GT_-' + 'x'.repeat(39)
    mkdirSync(home, { recursive: true }); mkdirSync(out, { recursive: true })
    const env = { ...winEnv(home), SMART_FLASH_TOKEN: secret }, deps = { homedir: home, env, pathEntries: [] }, clients = await registry(deps)
    for (const id of ['opencode', 'codex-cli', 'hermes', 'zed']) {
      const r1 = await init(id, { write: true }, 'en', deps, clients); assert.deepEqual([r1.ok, r1.write?.status], [true, 'created'], `${id}: ${r1.error}`)
      const file = configTarget(id, deps).file, bytes = readFileSync(file), text = bytes.toString('utf8')
      assert.ok(!text.includes(secret) && !/sk-[a-zA-Z0-9_-]{10,}|Bearer\s+\S{20,}/.test(text), id + ' wrote plaintext token')
      const r2 = await init(id, { write: true }, 'en', deps, clients); assert.ok(r2.ok && r2.write?.status === 'unchanged' && readFileSync(file).equals(bytes), id)
    }
    let esc; try { esc = (await init('codex-cli', { write: true }, 'en', { ...deps, env: { ...env, CODEX_HOME: out } }, clients)).error } catch (e) { esc = e.message }
    assert.equal(esc, 'CONFIG_UNSAFE', '$HOME escape')
    const jHome = join(dir, 'J Home'), jEnv = winEnv(jHome), jDeps = { homedir: jHome, env: jEnv, pathEntries: [] }; mkdirSync(jHome, { recursive: true })
    mkLink(configTarget('opencode', jDeps).directory, out)
    assert.equal((await init('opencode', { write: true }, 'en', jDeps, clients)).error, 'CONFIG_UNSAFE', 'junction/symlink')
    assert.equal(runScan({ all: true, json: true, home: jHome, env: jEnv, pathEntries: [] }).harnesses.find(h => h.id === 'opencode').status, 'unsafe-link')
    assert.deepEqual(readdirSync(out), [], 'escaped $HOME')
    const before = snapTree(home), scan = runScan({ all: true, json: true, home, env, pathEntries: [] })
    assert.ok(scan.ok && scan.readOnly && scan.summary.unsafeLinks === 0 && scan.summary.configured >= 4); assert.deepEqual(snapTree(home), before, 'scan mutated filesystem')
    const fakeHome = win32.join('C:/', 'Users', 'AliceSecret')
    for (const format of ['markdown', 'json']) {
      const diag = buildDiagBundle({ version: '0.7.0', platform: process.platform, arch: process.arch, nodeVersion: process.version, home: fakeHome, username: 'AliceSecret', format,
        scanResult: { harnesses: [{ id: 'zed', status: 'configured', configDisplay: win32.join(fakeHome, 'a.json'), nextCommand: secret }] },
        statusResult: { ok: false, error: 'TOKEN_INVALID', token: gwTok, checks: [{ id: 'auth', state: 'fail', code: 'TOKEN_INVALID', action: 'Bearer ' + gwTok }] } })
      assertDiagClean(diag); for (const s of [secret, gwTok, 'AliceSecret']) assert.equal(diag.includes(s), false, `diag ${format} leaked ${s}`)
    }
  })
}

async function p5TypedSdkCodecs(repo) {
  const [{ toResponsesUsage, createResponsesStreamEncoder, aggregateResponsesResponse }, { createMessagesStreamEncoder }, { decodeChatRequest }, { createSseParser }, { createTokenIssuer, authenticateGatewayRequest }, { checkModelControls }, { toChatRequest }, { getCatalogProfile }, { describeModel }] =
    await loadAll(repo, 'subscription/', ['harness/openai-responses.mjs', 'harness/anthropic-messages.mjs', 'harness/openai-chat.mjs', 'harness/sse.mjs', 'harness/loopback-security.mjs', 'harness/model-controls.mjs', 'gateway-request.ts', 'profiles/catalog-0615.mjs', 'profiles/gateway-policy.ts'])
  const fullU = (i, c, o, r) => ({ input_tokens: i, input_tokens_details: { cached_tokens: c }, output_tokens: o, output_tokens_details: { reasoning_tokens: r }, total_tokens: i + o })
  assert.deepEqual([toResponsesUsage(undefined), toResponsesUsage({})], [null, null])
  assert.deepEqual(toResponsesUsage({ input: 24, output: 12 }), fullU(24, 0, 12, 0), 'ResponseUsage missing input_tokens_details/output_tokens_details')
  assert.deepEqual(toResponsesUsage({ input: 30, cacheRead: 10, output: 12, reasoning: 4 }), fullU(40, 10, 12, 4))
  const rEvs = [{ kind: 'start', id: 'r1' }, { kind: 'open', index: 0, block: { kind: 'text', value: 'ok' } }, { kind: 'close', index: 0 }, { kind: 'usage', usage: { input: 24, output: 12 } }, { kind: 'finish', reason: 'stop' }]
  const rEnc = createResponsesStreamEncoder({ model: MODEL, createdAt: 1700000000 }), rFrames = parseSse(createSseParser, rEvs.flatMap(e => rEnc.push(e)).join('')).map(f => JSON.parse(f.data))
  const created = rFrames.find(f => f.type === 'response.created').response, done = rFrames.find(f => f.type === 'response.completed').response
  assert.deepEqual([created.tools, done.tools, aggregateResponsesResponse(rEvs, { model: MODEL, createdAt: 1700000000 }).tools], [[], [], []])
  assert.notEqual(created.tools, done.tools); assert.deepEqual(done.usage, fullU(24, 0, 12, 0))
  const mEnc = createMessagesStreamEncoder({ model: MODEL }), mEvs = [{ kind: 'start', id: 'm1' }, { kind: 'open', index: 0, block: { kind: 'text', value: 'hi' } }, { kind: 'close', index: 0 }, { kind: 'finish', reason: 'stop' }]
  const mFrames = parseSse(createSseParser, mEvs.flatMap(e => mEnc.push(e)).join('')).map(f => JSON.parse(f.data))
  assert.deepEqual([mFrames.find(f => f.type === 'message_start').message.usage.input_tokens, mFrames.find(f => f.type === 'message_delta').usage.output_tokens, mEnc.finalResponse.usage], [0, 0, { input_tokens: 0, output_tokens: 0 }])
  const issuer = createTokenIssuer(), tok = issuer.issue('codebuddy'), other = issuer.issue('other')
  const auth = rawHeaders => authenticateGatewayRequest({ socket: { remoteAddress: '127.0.0.1', localPort: 18432 }, method: 'POST', url: '/v1/chat/completions', rawHeaders }, issuer)
  assert.equal(auth(['Host', '127.0.0.1:18432', 'Authorization', 'Bearer ' + tok, 'x-api-key', tok]).clientId, 'codebuddy')
  for (const bad of [['Authorization', 'Bearer ' + tok, 'x-api-key', other], ['Authorization', 'Bearer ' + tok, 'Authorization', 'Bearer ' + tok], ['x-goog-api-key', tok, 'Authorization', 'Bearer ' + tok]])
    assert.throws(() => auth(['Host', '127.0.0.1:18432', ...bad]), { code: 'UNAUTHORIZED' })
  const go = getCatalogProfile('go'), ollama = getCatalogProfile('ollama'), msgs = [{ role: 'user', content: 'hi' }]
  const flashRow = describeModel(MODEL, [{ product: go, target: { model: 'deepseek-v4.1-flash' } }], ['chat', 'messages', 'responses'])
  const goBind = { id: MODEL, target: { model: 'deepseek-v4.1-flash' }, product: go }, olBind = { id: MODEL, target: { model: 'deepseek-v4.1-flash:1214' }, product: ollama }
  const on = decodeChatRequest({ model: MODEL, messages: msgs, enable_thinking: true }), off = decodeChatRequest({ model: MODEL, messages: msgs, enable_thinking: false })
  assert.equal(checkModelControls(on, flashRow).reasoningField, 'reasoning_content')
  assert.deepEqual(toChatRequest(on, goBind).thinking, { type: 'enabled' }, 'enable_thinking upstream forwarding')
  assert.deepEqual([toChatRequest(off, goBind).thinking, toChatRequest(off, olBind).reasoning_effort], [{ type: 'disabled' }, 'none'])
  assert.throws(() => decodeChatRequest({ model: MODEL, messages: msgs, enable_thinking: 'true' }), { code: 'INVALID_REASONING' })
  assert.throws(() => decodeChatRequest({ model: MODEL, messages: msgs, enable_thinking: false, reasoning_effort: 'high' }), { code: 'INVALID_REASONING' })
}

async function p6ExportClosure(repo) {
  const { checkExport } = await import('./publish.mjs')
  const pin = JSON.parse(readFileSync(join(repo, 'scripts/dsh-canary/base.json'), 'utf8')).dsh
  assert.match(pin, /^\d+\.\d+\.\d+(?:-rc\.\d+)?$/)
  for (const version of [process.env.SF_GATE_DSH, process.env.SF_LOCAL_DSH]) {
    if (version) assert.equal(pin, version, 'DSH release target and detected host disagree')
  }
  assert(checkExport(repo) > 0, 'Empty public export')
}

const PROBES = [['p1-cjk-drain', p1CjkDrain], ['p2-inv05-boundary', p2Inv05Boundary], ['p3-rollback-storage', p3RollbackStorage], ['p4-cli-safety', p4CliSafety], ['p5-typed-sdk-codecs', p5TypedSdkCodecs], ['p6-export-closure', p6ExportClosure]]
export async function runProbes(repoPath) {
  const repo = resolve(repoPath), tStart = performance.now(), probes = []; assert.ok(existsSync(repo), 'repo not found: ' + repo)
  for (const [id, fn] of PROBES) {
    const t0 = performance.now()
    try { await fn(repo); probes.push({ id, ok: true, ms: Math.round(performance.now() - t0) }) }
    catch (err) { probes.push({ id, ok: false, ms: Math.round(performance.now() - t0), error: (err?.message ?? String(err)).split(/\r?\n/)[0] }) }
  }
  const passed = probes.filter(p => p.ok).length; return { repo, passed, failed: probes.length - passed, totalMs: Math.round(performance.now() - tStart), probes }
}
if (import.meta.main) {
  const args = process.argv.slice(2), i = args.indexOf('--repo'), asJson = args.includes('--json')
  if (i === -1 || !args[i + 1]) { console.error('Usage: node l1-micro-probes.mjs --repo <path> [--json]'); process.exit(2) }
  const deadline = setTimeout(() => { console.error('L1 exceeded 15s'); process.exit(1) }, 15_000)
  const res = await runProbes(args[i + 1])
  clearTimeout(deadline)
  if (asJson) console.log(JSON.stringify(res))
  else { for (const p of res.probes) console.log(`${p.ok ? 'PASS' : 'FAIL'} ${p.id} (${p.ms}ms)${p.ok ? '' : ' :: ' + p.error}`); console.log(`L1: ${res.passed}/${res.probes.length} PASS in ${res.totalMs}ms (${(res.totalMs / 1000).toFixed(2)}s)`) }
  process.exit(res.failed === 0 && res.totalMs <= 15_000 ? 0 : 1)
}
