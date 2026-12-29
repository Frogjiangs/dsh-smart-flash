import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Socket } from 'node:net'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { openOwnerGateway } from '../../../../../scripts/smart-flash-cli.mjs'
import { configTarget } from '../../../../../scripts/cli/config-targets.mjs'
import { DEFAULT_MODEL } from '../../../../../scripts/cli/usage.mjs'
import { home, run, secret, token } from './fixtures.mjs'

const wires = ['chat', 'responses', 'messages', 'gemini']
const health = { ok: true, mode: 'loopback', capabilities: { toolsSupported: true, toolWires: wires } }
const model = { object: 'model', id: DEFAULT_MODEL, capabilities: { wires, toolWires: wires } }
const models = { object: 'list', data: [model] }
const unauth = { error: { code: 'UNAUTHORIZED', message: secret } }
const responses = [[401, unauth], [200, health], [200, models]]

async function listen(replies, fn) {
  const seen = []
  const server = createServer((req, res) => {
    const index = seen.push({ method: req.method, path: req.url, headers: req.headers }) - 1
    const [status, body] = replies[index] ?? [500, {}]
    if (status === 0) return
    res.writeHead(status, { 'Content-Type': 'application/json', Location: '/redirect' })
    res.end(JSON.stringify(body))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try { await fn(server.address().port, seen) }
  finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

export function registerDoctor(test) {
  test('the CLI owner exposes Gemini to doctor only for a model with the wire enabled', async () => {
    let eligible = true
    const gateway = await openOwnerGateway({
      engine: { run: assert.fail },
      listModels: () => [eligible ? model : { id: DEFAULT_MODEL, capabilities: { wires: ['chat'] } }],
    }, 0)
    try {
      const env = { SMART_FLASH_TOKEN: gateway.issueToken('cli') }
      const inspect = () => run(['doctor', 'gemini-cli', '--port=' + gateway.port], { env })
      assert.equal((await inspect()).ok, true)
      eligible = false
      assert.equal((await inspect()).error, 'WIRE_UNAVAILABLE')
    } finally { await gateway.close() }
  })

  test('a valid profile without our provider is optional, a conflicting entry is not', () => home(async deps => {
    const { file, directory } = configTarget('codex-cli', deps)
    mkdirSync(directory, { recursive: true })
    const ordinary = 'model = "other"\n[notice.model_migrations]\n"gpt-5.5" = "another"\n'
    writeFileSync(file, ordinary)
    const optional = await run(['doctor', '--offline'], deps)
    assert.equal(optional.ok, true)
    assert.equal(optional.checks.find(item => item.id === 'codex-cli').state, 'skip')
    assert.equal((await run(['doctor', 'codex', '--offline'], deps)).error, 'CONFIG_MISSING')
    writeFileSync(file, ordinary + '[model_providers.smart_flash]\nname = "other"\n')
    assert.equal((await run(['doctor', '--offline'], deps)).error, 'CONFIG_CONFLICT')
    writeFileSync(file, ordinary)
    assert.equal((await run(['init', 'codex', '--write'], deps)).write.status, 'updated')
    assert.equal((await run(['init', 'pi', '--wire', 'gemini', '--write'], deps)).write.status, 'created')
    assert.equal((await run(['doctor', '--offline'], deps)).ok, true)
    assert.equal((await run(['doctor', 'pi', '--wire', 'chat', '--offline'], deps)).error, 'CONFIG_CONFLICT')
  }))

  test('offline makes zero socket calls and checks selected vs optional files', () => home(async deps => {
    const connect = Socket.prototype.connect
    let count = 0
    Socket.prototype.connect = function () { count++; throw Error(secret) }
    try {
      const result = await run(['doctor', '--offline'], deps)
      assert.equal(result.ok, true)
      assert.equal(result.checks.filter(item => item.code === 'CONFIG_MISSING').length, 35)
      assert.equal(result.checks.find(item => item.id === 'network').state, 'skip')
      assert.equal((await run(['doctor', 'opencode', '--offline'], deps)).error, 'CONFIG_MISSING')
      const { file, directory } = configTarget('opencode', deps)
      mkdirSync(directory, { recursive: true })
      writeFileSync(file, '{' + secret)
      assert.equal((await run(['doctor', '--offline'], deps)).ok, true)
      writeFileSync(file, '{"smart_flash"' + secret)
      assert.equal((await run(['doctor', '--offline'], deps)).error, 'CONFIG_INVALID')
      assert.deepEqual(readdirSync(directory), ['opencode.json'])
      assert.equal((await run(['doctor', '--offline', '--token-env=MISSING'], deps)).error, 'TOKEN_MISSING')
      deps.env.SMART_FLASH_TOKEN = secret
      assert.equal((await run(['doctor', '--offline'], deps)).error, 'TOKEN_INVALID')
      for (const id of ['t3-code', 'cursor', 'windsurf']) {
        const guide = await run(['doctor', id, '--json', '--lang=zh'], { get env() { throw Error(secret) } })
        assert.equal(guide.ok, true)
        assert.ok(guide.checks.every(item => item.state === 'skip'))
        assert.match(guide.checks.at(-1).action, /[\u3400-\u9fff]/)
        assert.equal(guide.checks.at(-1).code, 'manual_check')
      }
      assert.equal(count, 0)
    } finally { Socket.prototype.connect = connect }
  }))

  for (const [id, wire, key] of [
    ['generic', 'chat', 'authorization'], ['claude-code', 'messages', 'authorization'],
    ['generic', 'messages', 'x-api-key'], ['generic', 'gemini', 'x-goog-api-key'], ['generic', 'responses', 'authorization'],
  ]) test('doctor sends exactly three local GETs for ' + id + '/' + wire, () => listen(responses, async (port, seen) => {
    const env = { MY_KEY: token, HTTP_PROXY: 'http://127.0.0.1:1', NODE_USE_ENV_PROXY: '1' }
    const result = await run(['doctor', id, '--port=' + port, '--token-env', 'MY_KEY', '--wire', wire], { env })
    assert.equal(result.ok, true, JSON.stringify(result))
    for (const id of ['token', 'auth', 'models', 'wire', 'tools']) {
      assert.equal(result.checks.find(item => item.id === id).state, 'pass')
    }
    assert.deepEqual(seen.map(item => [item.method, item.path]), [
      ['GET', '/healthz'], ['GET', '/healthz'], ['GET', '/v1/models'],
    ])
    for (const [i, { headers }] of seen.entries()) {
      assert.equal(headers.host, '127.0.0.1:' + port)
      const names = ['authorization', 'x-api-key', 'x-goog-api-key'].filter(name => name in headers)
      assert.deepEqual(names, i ? [key] : [])
      if (i) assert.ok(headers[key] === (key === 'authorization' ? 'Bearer ' : '') + token)
    }
  }))

  for (const [label, replies, code] of [
    ['redirect', [[302, unauth]], 'WRONG_SERVICE'],
    ['unprotected', [[200, health]], 'WRONG_SERVICE'],
    ['unrelated 401', [[401, { error: { code: secret } }]], 'WRONG_SERVICE'],
    ['oversized response', [[401, { ...unauth, large: 'x'.repeat(1024 * 1024) }]], 'WRONG_SERVICE'],
    ['bad token', [responses[0], [401, unauth]], 'AUTH_FAILED'],
    ['malformed capabilities', [responses[0], [200, { ...health, capabilities: { toolWires: 'chat' } }]], 'WRONG_SERVICE'],
    ['wrong mode', [responses[0], [200, { ...health, mode: 'other' }]], 'WRONG_SERVICE'],
    ['empty scope', [...responses.slice(0, 2), [200, { ...models, data: [] }]], 'NO_MODELS'],
    ['other model', [...responses.slice(0, 2), [200, { ...models, data: [{ id: secret }] }]], 'MODEL_UNAVAILABLE'],
    ['wrong wire', [...responses.slice(0, 2), [200, { ...models, data: [{ ...model, capabilities: { wires: ['chat'] } }] }]], 'WIRE_UNAVAILABLE'],
    ['no native tools', [...responses.slice(0, 2), [200, { ...models, data: [{ ...model, capabilities: { wires, toolWires: [] } }] }]], 'TOOLS_UNAVAILABLE'],
    ['deadline', [[0, null]], 'GATEWAY_TIMEOUT'],
  ]) test('doctor handles ' + label + ' without redirects, retries, or response echoes', () => listen(replies, async (port, seen) => {
    const result = await run(['doctor', 'claude-code', '--json', '--port=' + port, '--lang=zh'], { env: { SMART_FLASH_TOKEN: token } })
    assert.equal(result.error, code)
    assert.equal(seen.length, replies.length)
    assert.ok(!JSON.stringify(seen[0]).includes(token))
  }))

  test('doctor reports unknown model capabilities without claiming proof', () =>
    listen([...responses.slice(0, 2), [200, { ...models, data: [{ id: DEFAULT_MODEL }] }]], async port => {
      const result = await run(['doctor', 'generic', '--port=' + port], { env: { SMART_FLASH_TOKEN: token } })
      assert.equal(result.checks.filter(item => item.id === 'tools').length, 1)
      assert.equal(result.checks.filter(item => item.code === 'CAPABILITY_UNKNOWN' && item.state === 'skip').length, 2)
    }))

  test('a missing token permits only the unauthenticated service check', () => listen(responses, async (port, seen) => {
    const result = await run(['doctor', 'generic', '--port=' + port], { env: {} })
    assert.equal(result.error, 'TOKEN_MISSING')
    assert.equal(seen.length, 1)
    assert.ok(!seen[0].headers.authorization)
  }))

  test('connection refusal still allows local diagnostics', () => home(async deps => {
    let port
    await listen([], p => { port = p })
    const result = await run(['doctor', 'continue', '--port=' + port], deps)
    assert.equal(result.error, 'GATEWAY_OFF')
    assert.equal(result.checks.at(-1).code, 'CONFIG_MISSING')
    assert.deepEqual(readdirSync(deps.homedir), [])
  }))
}
