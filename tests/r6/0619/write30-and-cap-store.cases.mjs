import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { openClientCapsStore as open } from '../../../subscription/gateway-client-caps-store.mjs'
import { renderWrite30Recipe as recipe, WRITE30_WIRES } from '../../../subscription/harness/templates/write30-recipes.mjs'
import { createClientLimiter } from '../../../subscription/gateway-client-caps.mjs'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const template = join(root, 'subscription/harness/templates/write30-recipes.mjs')
const one = { maxConcurrent: 1 }, read = path => readFileSync(path, 'utf8')
const secret = randomBytes(32).toString('base64url')

function seed(file) {
  const routes = ['go', 'go', 'ollama', 'official', 'volcengine-ark-coding', 'bailian-coding-plan', 'command-code', 'deepseek-api']
  const groups = routes.map((route, i) => ({ id: 'g' + i, label: 'Group ' + i, route, limit: i + 1 }))
  const endpoints = groups.map(g => ({ ...g, group: g.id, enabled: g.route !== 'official' }))
  const full = { revision: 13, groups, endpoints }
  const legacy = { revision: 13, groups: groups.slice(0, 4), endpoints: endpoints.slice(0, 4) }
  const db = new DatabaseSync(file)
  try {
    for (const [table, plan] of [['endpoint_config', legacy], ['endpoint_config_v2', full]]) {
      db.exec('CREATE TABLE ' + table + ' (singleton INTEGER PRIMARY KEY, rev INTEGER NOT NULL, body TEXT NOT NULL) STRICT')
      db.prepare('INSERT INTO ' + table + ' VALUES(1,13,?)').run(JSON.stringify(plan))
    }
  } finally { db.close() }
  return full
}

export function registerWrite30AndCapStore(test) {
  function isolated(name, run) {
    test(name, async () => {
      const dir = mkdtempSync(join(root, '.caps-'))
      try { await run(dir, join(dir, 'gateway/client-caps.v1.json')) }
      finally { rmSync(dir, { recursive: true, force: true }) }
    })
  }

  isolated('partial updates survive restart and hydrate real concurrency and burst limits', (dir, file) => {
    const store = open(dir), id = randomUUID()
    assert.equal(existsSync(file), false)
    store.setClientCap(id, { ...one, token: secret })
    store.setClientCap(id, { maxPerWindow: 1 })
    assert.deepEqual(JSON.parse(read(file)), { schemaVersion: 1, clients: { [id]: { ...one, maxPerWindow: 1 } } })
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
    const saved = open(dir), limiter = createClientLimiter({ now: () => 0 })
    assert.deepEqual(saved.hydrate(limiter), [])
    const permit = limiter.acquire(id)
    assert.equal(limiter.acquire(id).reason, 'concurrency')
    permit.release()
    assert.equal(limiter.acquire(id).reason, 'burst')
    assert.equal(saved.clearClient(id), true)
    assert.equal(open(dir).capFor(id), undefined)
    assert.deepEqual(readdirSync(dirname(file)), ['client-caps.v1.json'])
  })

  isolated('future fields survive edits but stay out of caps and limiter calls', (dir, file) => {
    mkdirSync(dirname(file))
    const clients = { 'agent:one.v2': one, alice: { ...one, newFlag: 7 }, bob: { maxPerWindow: 9 }, bad: { maxConcurrent: 33 } }
    clients.futureOnly = { maxPerDay: 70 }
    writeFileSync(file, JSON.stringify({ schemaVersion: 3, future: true, clients }))
    const store = open(dir), limiter = createClientLimiter()
    assert.deepEqual(store.hydrate(limiter), ['agent:one.v2'])
    assert.equal(limiter.snapshot().bob.windowLimit, 9)
    assert.equal(store.capFor('bad'), undefined)
    assert.equal(store.capFor('futureOnly'), undefined)
    assert.deepEqual({ ...store.capFor('alice') }, one)
    store.setClientCap('alice', { maxPerWindow: 600 })
    const data = JSON.parse(read(file))
    assert.deepEqual(data.clients.futureOnly, clients.futureOnly)
    assert.deepEqual([data.schemaVersion, data.future, data.clients.alice.newFlag], [3, true, 7])
    assert.equal(open(dir).capFor('agent:one.v2').maxConcurrent, 1)
    assert.equal(open(dir).capFor('bob').maxPerWindow, 9)
  })

  isolated('hydration reports a full limiter and propagates unexpected failures', dir => {
    const store = open(dir), limiter = createClientLimiter({ maxClients: 1 })
    const permit = limiter.acquire('busy', one)
    store.setClientCap('other', one)
    assert.deepEqual(store.hydrate(limiter), ['other'])
    permit.release()
    assert.deepEqual(store.hydrate(limiter), [])
    assert.equal(limiter.snapshot().other.limit, 1)
    assert.throws(() => store.hydrate({ setClientCap() { throw new TypeError('unexpected') } }), /unexpected/)
  })

  isolated('prototype names are inert and inherited limits are ignored', (dir, file) => {
    mkdirSync(dirname(file))
    const clients = { ['__proto__']: { ...one, polluted: true }, constructor: one, toString: one }
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, clients }))
    const store = open(dir)
    assert.equal(Object.getPrototypeOf(store.snapshot()), null)
    assert.equal(Object.getPrototypeOf(store.capFor('__proto__')), null)
    assert.throws(() => store.setClientCap('h', Object.create(one)), RangeError)
    store.setClientCap('__proto__', { maxPerWindow: 2 })
    assert.equal(open(dir).capFor('__proto__').maxPerWindow, 2)
    assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false)
  })

  isolated('invalid IDs and limits fail before writes, including client 65', (dir, file) => {
    const store = open(dir)
    for (const id of ['', null, 1, 'a/b', 'a b', 'a\n', 'x'.repeat(65), secret]) assert.throws(() => store.setClientCap(id, one))
    for (const [key, high] of [['maxConcurrent', 32], ['maxPerWindow', 600]]) {
      for (const n of ['1', null, 0, -1, 1.5, NaN, Infinity, high + 1]) {
        assert.throws(() => store.setClientCap('a', { [key]: n }), RangeError)
      }
    }
    for (const row of [null, [], {}, { token: secret }]) assert.throws(() => store.setClientCap('a', row))
    assert.equal(existsSync(file), false)
    const id = 'x'.repeat(64)
    store.setClientCap(id, { maxConcurrent: 32, maxPerWindow: 600 })
    for (let i = 1; i < 64; i++) store.setClientCap('id-' + i, one)
    assert.throws(() => store.setClientCap('new', one), RangeError)
    store.setClientCap(id, one)
    assert.equal(Object.keys(open(dir).snapshot()).length, 64)
    const data = JSON.parse(read(file))
    data.clients.overflow = one
    writeFileSync(file, JSON.stringify(data))
    assert.equal(Object.keys(open(dir).snapshot()).length, 64)
    assert.equal(open(dir).unreadable, true)
  })

  isolated('malformed or unsupported data falls back without overwriting the source', (dir, file) => {
    mkdirSync(dirname(file))
    for (const raw of ['{', 'null', '{"schemaVersion":0,"clients":{}}', '{"schemaVersion":1,"clients":[]}']) {
      writeFileSync(file, raw)
      const store = open(dir)
      assert.equal(store.unreadable, true)
      assert.deepEqual(Object.keys(store.snapshot()), [])
      assert.throws(() => store.setClientCap('a', one))
      assert.equal(read(file), raw)
    }
  })

  isolated('failed rename leaves memory untouched and removes staging files', (dir, file) => {
    const store = open(dir)
    store.setClientCap('a', one)
    renameSync(file, file + '.saved')
    mkdirSync(file)
    assert.throws(() => store.setClientCap('a', { maxConcurrent: 2 }))
    assert.equal(store.capFor('a').maxConcurrent, 1)
    assert.deepEqual(readdirSync(dirname(file)).sort(), ['client-caps.v1.json', 'client-caps.v1.json.saved'])
  })

  isolated('caps preserve v1 and v2 SQLite data and all eight endpoints', dir => {
    const file = join(dir, 'endpoints.sqlite'), expected = seed(file), before = readFileSync(file)
    open(dir).setClientCap('a', { maxConcurrent: 12 })
    open(dir).setClientCap('a', { maxPerWindow: 90 })
    assert.equal(open(dir).capFor('a').maxConcurrent, 12)
    assert.deepEqual(readFileSync(file), before)
    const rollback = new LocalEndpointStore(file)
    try { assert.deepEqual(rollback.read(), expected) } finally { rollback.close() }
  })

  for (const lang of ['en', 'zh']) for (const shell of ['sh', 'pwsh']) {
    test(lang + ' ' + shell + ' explicit models, fresh aliases, air-gapped guidance and env-only secrets', () => {
      const model = 'demo-flash-2', tokenEnv = 'R6_WRITE30_TOKEN', opts = { model, tokenEnv, lang, shell, token: secret }
      const zero = recipe('zeroclaw', opts), command = "zeroclaw agent -a smart_flash -p custom.smart_flash --model '" + model + "'"
      assert.ok(zero.launch.includes('\n' + (shell === 'sh' ? '  ' : '') + command + '\n') && zero.launch.includes(tokenEnv))
      assert.match(zero.launch, shell === 'pwsh' ? /pwsh -NoProfile -Command @'\n/ : /^\(\n  export ZEROCLAW_/)
      assert.doesNotMatch([zero.launch, ...zero.instructions].join(' '), /-p custom\.smart_flash(?! --model )/)
      for (const text of ['agents__smart_flash__model_provider', 'agents__smart_flash__risk_profile', 'risk_profiles__smart_flash__level']) assert.ok(zero.launch.includes('ZEROCLAW_' + text), text)
      assert.match(zero.instructions.join(' '), /-a smart_flash|after -a/)
      assert.doesNotMatch(zero.snippet, /api_key|\[agents\.|\[risk_profiles\./)
      for (const [id, wires] of Object.entries(WRITE30_WIRES)) for (const wire of wires) {
        const seen = recipe(id, { ...opts, wire }), text = seen.instructions.join(' ')
        assert.equal(JSON.stringify(seen).includes(secret), false)
        assert.equal(/\p{Script=Han}/u.test(JSON.stringify(seen)), lang === 'zh')
        if (id !== 'openclaw') continue
        assert.equal(seen.launch, 'openclaw agent exec --model smart-flash/' + model)
        assert.deepEqual(seen.value.apiKey, { source: 'env', provider: 'default', id: tokenEnv })
        for (const hint of ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'web_search', lang === 'en' ? 'unset' : '取消设置']) assert.ok(text.includes(hint))
      }
      for (const key of ['model', 'tokenEnv']) for (const id of ['zeroclaw', 'openclaw']) {
        assert.throws(() => recipe(id, { [key]: secret }))
      }
    })
  }

  test('browser template has no Node imports', () => assert.doesNotMatch(read(template), /node:|\brequire\s*\(/))
  const binary = process.env.ESBUILD_BINARY_PATH
  if (binary) test('esbuild browser ESM bundle contains no Node dependencies', () => {
    const code = execFileSync(binary, [template, '--bundle', '--platform=browser', '--format=esm'], { encoding: 'utf8', windowsHide: true })
    assert.match(code, /export\s*\{[^}]*renderWrite30Recipe/)
    assert.doesNotMatch(code, /node:|\brequire\s*\(/)
  })
}
