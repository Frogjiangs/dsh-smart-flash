import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createConnections } from '../../../subscription/gateway-connect.ts'
import { openGrants, parseGatewayCommand } from '../../../subscription/gateway-grants.ts'
import { written } from '../../../subscription/gateway-launch.ts'
import { getHarness, renderHarnessPlan } from '../../../subscription/harness/templates/index.mjs'
import { panelLaunch } from '../../../subscription/harness/templates/launchers.mjs'
import { home, run } from '../0616/harness/e-cli/fixtures.mjs'

const id = 'openclaude', model = 'deepseek-v4.1-flash-1214', port = 18432
const scope = { harnessId: id, model, wire: 'gemini-generate' }

// A fresh interactive session rejects an unapproved API key. CI explicitly requires one.
test('OpenClaude Messages uses a bearer token interactively and switches to an API key only in CI', () => {
  const token = 'SMART_FLASH_OPENCLAUDE_TOKEN'
  for (const shell of ['sh', 'pwsh']) {
    const { guide } = renderHarnessPlan(id, { shell, port, model, tokenEnv: token, contextWindow: 128000, maxOutputTokens: 16384 })
    const launch = guide.snippet
    assert.match(launch, /ANTHROPIC_AUTH_TOKEN.*SMART_FLASH_OPENCLAUDE_TOKEN/)
    assert.match(launch, /CI.*ANTHROPIC_API_KEY.*ANTHROPIC_AUTH_TOKEN/)
    // Windows PowerShell 5.1 strips embedded double quotes from the nested -Command.
    if (shell === 'pwsh') assert.match(launch, /-match '[^']+'/)
    assert.doesNotMatch(launch, /unset CI|\$env:CI\s*=/)
    assert.match(launch, /OPENCLAUDE_MAX_CONTEXT_TOKENS/)
    assert.match(launch, /OPENCLAUDE_MAX_OUTPUT_TOKENS/)
    assert.doesNotMatch(launch, /CLAUDE_CODE_MAX_/)
    if (shell === 'sh') for (const windows of [false, true]) {
      const { script } = panelLaunch(id, guide, model, token, windows)
      assert.match(script, /ANTHROPIC_AUTH_TOKEN=.*SMART_FLASH_OPENCLAUDE_TOKEN/)
      assert.match(script, /CI.*ANTHROPIC_API_KEY=.*ANTHROPIC_AUTH_TOKEN/)
      assert.match(script, /ANTHROPIC_BASE_URL=.*127\.0\.0\.1:18432/)
      assert.doesNotMatch(script, /unset CI|set "CI=|ANTHROPIC_API_KEY=.*SMART_FLASH_OPENCLAUDE_TOKEN/)
    }
  }
})

test('OpenClaude Gemini sends Chat requests, so it cannot be selected for a new connection', () => home(async deps => {
  assert.deepEqual(getHarness(id).wires, ['messages', 'chat', 'responses'])
  assert.throws(() => renderHarnessPlan(id, { port, model, wire: 'gemini' }))
  assert.equal((await run(['init', id, '--wire', 'gemini'], deps)).error, 'UNSUPPORTED_WIRE')
  for (const kind of ['gatewayPreview', 'gatewayCreateClient']) {
    assert.throws(() => parseGatewayCommand({ kind, ...scope }), /INVALID_GATEWAY_COMMAND/)
  }
}))

test('an older OpenClaude Gemini launcher can only be removed, with other grants untouched', () => home(async deps => {
  for (const windows of [true, false]) {
    const dir = join(deps.homedir, windows ? 'win' : 'unix')
    mkdirSync(dir, { mode: 0o700 })
    const grants = openGrants(dir), file = join(dir, 'clients.json')
    const issue = () => grants.create({ ...scope, wire: 'anthropic-messages' }, grants.issuer.issue)
    const keep = issue(), { clientId, token } = issue()
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    saved.clients.find(c => c.clientId === clientId).wire = scope.wire
    writeFileSync(file, JSON.stringify(saved))
    const extra = 'sf-openclaude' + (windows ? '.cmd' : ''), script = join(dir, extra)
    const body = windows ? '@echo off\r\nopenclaude %*\r\n' : '#!/bin/sh\nexec openclaude "$@"\n'
    writeFileSync(script, body, { mode: 0o700 })
    writeFileSync(join(dir, 'connection-' + clientId + '.json'), JSON.stringify({ port, owned: false, extra, ...written({ body }) }))
    const restored = openGrants(dir)
    const panel = createConnections(dir, { ...deps, windows, userEnv: { read: async () => '', replace: async () => {} } })
    panel.restore(restored)
    await panel.refresh(restored, () => true, () => true)
    const s = panel.list(restored).find(c => c.clientId === clientId)
    assert.equal(s.removalOnly, true)
    assert.equal(s.connection, undefined)
    assert.equal(readFileSync(script, 'utf8'), body)
    assert.equal(restored.issuer.verify('Bearer ' + token), undefined)
    assert.throws(() => restored.issuer.issue(clientId), /INVALID_CLIENT/)
    const gone = await panel.disconnect(restored.get(clientId), restored.issuer.revoke, true)
    assert.ok(gone.ok && gone.revoked)
    assert.equal(existsSync(script), false)
    assert.equal(restored.issuer.verify('Bearer ' + keep.token), keep.clientId)
  }
}))
