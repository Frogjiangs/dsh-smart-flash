import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from '../../../scripts/smart-flash-cli.mjs'
import { configTarget } from '../../../scripts/cli/config-targets.mjs'
import { runCaps } from '../../../scripts/cli/caps-cmd.mjs'
import { createGatewayEngine } from '../../../subscription/gateway-engine.ts'
import { openClientCapsStore } from '../../../subscription/gateway-client-caps-store.mjs'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { decodeChatRequest } from '../../../subscription/harness/openai-chat.mjs'
import { done, frame, ownerFixture } from '../0617/owner/fixture.ts'

export function registerIntegration(test) {
  test('all five additions round-trip non-default settings through scan, doctor, diag and remove', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sf-cli-')), token = 'T'.repeat(43)
    const deps = { homedir: home, env: { HOME: home, USERPROFILE: home, SMART_FLASH_TOKEN: token }, pathEntries: [] }
    const cli = (...args) => runCli(args, deps)
    const ids = ['aider', 'zed', 'zeroclaw', 'openclaw', 'nanobot']
    const flags = ['--port', '19283', '--context-window', '65536', '--max-output-tokens', '64000']
    try {
      assert.equal((await cli('init', 'openclaw', '--token-env', 'low')).error, 'INVALID_TOKEN_ENV')
      for (const id of ids) {
        const result = await cli('init', id, '--write', ...flags)
        assert.equal(result.write?.status, 'created', result.text)
        if (id === 'nanobot') assert.ok(result.text.includes('/model smart_flash'))
        const text = readFileSync(configTarget(id, deps).file, 'utf8')
        assert.ok(text.includes('19283') && text.includes('32768') && !text.includes(token), id)
        assert.equal((await cli('init', id, '--write', ...flags)).write.status, 'unchanged')
      }
      const report = await cli('doctor', '--offline', '--port', '19283')
      for (const id of ids) assert.equal(report.checks.find(c => c.id === id)?.state, 'pass', report.text)
      const wrong = await cli('doctor', '--offline')
      assert.equal(wrong.checks.find(c => c.id === 'aider')?.code, 'CONFIG_CONFLICT')
      const scan = await cli('scan', '--json')
      assert.equal(scan.summary.configured, 5)
      const diag = await cli('diag', '--json')
      const parsed = JSON.parse(diag.text)
      const { version } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'))
      assert.deepEqual([parsed.version, parsed.scan.summary.configured, parsed.status, parsed.telemetry], [version, 5, null, null])
      assert.ok(!diag.text.includes(token) && !diag.text.includes(home))
      for (const id of ids) assert.equal((await cli('remove', id, ...flags)).write.status, 'removed')
      assert.equal((await cli('scan', '--json')).summary.configured, 0)
    } finally { rmSync(home, { recursive: true, force: true }) }
  })

  test('caps list, set and clear share the gateway state directory', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sf-policy-'))
    const cli = (...args) => runCli(['caps', ...args, '--json'], { homedir: home, env: {} })
    try {
      assert.deepEqual((await cli('list')).caps, [])
      assert.equal((await cli('set', 'claude', '--max-concurrent', '3')).client, 'claude-code')
      const root = join(home, '.dsh', 'state', 'smart-flash-subscriptions')
      assert.equal(openClientCapsStore(root).capFor('claude-code').maxConcurrent, 3)
      assert.equal((await cli('clear', 'claude')).changed, true)
      assert.equal(openClientCapsStore(root).capFor('claude-code'), undefined)
    } finally { rmSync(home, { recursive: true, force: true }) }
  })

  test('owner applies only explicit limits and clears revoked grants without erasing later CLI edits', async () => {
    const f = await ownerFixture({ off: true })
    const set = client => runCaps({ home: f.root, storePath: f.root, client, action: 'set', maxPerWindow: '1' })
    try {
      assert.equal(set('hermes').ok, true)
      await f.lines.verify('nanoPlan')
      const opened = await f.command({ kind: 'setGatewayEnabled', enabled: true })
      assert.equal(opened.phase, 'running')
      const post = token => fetch('http://127.0.0.1:' + opened.port + '/v1/chat/completions', {
        method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ model: f.model, messages: [{ role: 'user', content: 'hello' }] }),
      })
      const { token, clientId } = await f.issue('hermes', 'openai-chat')
      assert.equal((await post(token)).status, 200)
      const limited = await post(token)
      assert.equal(limited.status, 429)
      assert.ok(Number(limited.headers.get('retry-after')) >= 1)
      assert.equal((await limited.json()).error.code, 'RATE_LIMITED')
      const other = await f.issue('pi', 'openai-chat')
      for (let i = 0; i < 2; i++) assert.equal((await post(other.token)).status, 200)
      const before = await f.command({ kind: 'gatewayStatus' })
      const row = before.telemetry.clients.find(c => c.clientId === clientId)
      assert.deepEqual([row.okCount, row.errCount, row.lastErrorCode], [1, 1, 'RATE_LIMITED'])
      assert.equal(set(clientId).ok, true)
      assert.equal(set('zed').ok, true)
      const after = await f.command({ kind: 'gatewayRevokeClient', clientId })
      assert.ok(!after.telemetry.clients.some(c => c.clientId === clientId))
      assert.deepEqual(Object.keys(openClientCapsStore(f.root).snapshot()).sort(), ['hermes', 'zed'])
    } finally { await f.close() }
  })

  test('N5: prefer the last healthy seat when fallback reopens a revoked account', async () => {
    const f = await ownerFixture({ limit: 3, async *transport(_, __, admit) {
      assert.ok(admit())
      if (f.resolved.at(-1) === 'TEST_go') throw Object.assign(Error('revoked'), { status: 401 })
      yield Buffer.from(frame({ content: 'ok' }) + done)
    } })
    const held = []
    try {
      await f.lines.verify('go')
      await f.command({ kind: 'setGatewayMeteredPools', allow: true })
      assert.deepEqual(f.resolved.splice(0), ['TEST_go'])
      const { token } = await f.issue('hermes', 'openai-chat')
      for (const i of [1, 2]) held.push(f.lines.tryGatewaySeat({
        ids: new Set(['nanoPlan']), sessionId: 'ephemeral-aux:gateway:' + (90 + i), deadline: Date.now() + 5000,
      }))
      assert.ok(held.every(Boolean))
      assert.equal((await f.post(token)).status, 502)
      assert.equal((await f.post(token)).status, 200)
      assert.deepEqual(f.resolved, ['TEST_go', 'TEST_nanoPlan'])
    } finally {
      for (const seat of held) seat?.finish({ state: 'unsent' })
      await f.close()
    }
  })

  test('a busy healthy seat retries soft-avoided accounts without admitting a cooling seat', async () => {
    const product = getCatalogProfile('go')
    const target = { route: 'go', ref: 'opencode-go', model: product.supportedModelIds[0], baseURL: product.exactBases[0] }
    const rows = ['avoided', 'busy', 'cooling'].map(id => ({ ep: { id }, product, target, ref: 'KEY', key: id }))
    const selections = []
    const lines = { tryGatewaySeat({ ids }) {
      selections.push([...ids])
      if (ids.has('avoided')) return { endpointId: 'avoided', finish() {} }
    } }
    let first = true
    const deps = { lines, resolveCredential: async () => ({ value: 'offline-key' }), async *transport() {
      if (first) { first = false; throw Object.assign(Error(), { status: 502 }) }
      yield Buffer.from(frame({ content: 'ok' }) + done)
    } }
    const leases = { cooling: id => id === 'cooling', reserve: () => ({ sent: true, alive() {}, finish() {} }) }
    const routes = { renewing: () => false, candidates: () => rows, recheck: () => true }
    const { engine } = createGatewayEngine(deps, routes, leases, new AbortController().signal, () => true, () => {})
    const run = async () => {
      const turn = { ...decodeChatRequest({ model: 'flash', messages: [{ role: 'user', content: 'hello' }] }),
        session: { scope: 'client' }, affinity: { kind: 'none' }, requestId: 'r', deadline: Date.now() + 60000 }
      for await (const event of engine.run(turn, new AbortController().signal)) if (event.kind === 'finish') return true
    }
    await assert.rejects(run(), /UPSTREAM_ERROR/)
    assert.equal(await run(), true)
    assert.deepEqual(selections, [['avoided', 'busy'], ['busy'], ['avoided', 'busy']])
  })
}
