import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { configTarget } from '../../../scripts/cli/config-targets.mjs'
import { parseYaml } from '../../../scripts/cli/config-blocks.mjs'
import { createGateway, createFullGatewayOptions } from '../../../subscription/harness/gateway-server.mjs'
import { validateGatewayHop } from '../../../subscription/harness/anti-loop.mjs'
import { entry } from '../../../subscription/gateway-upgrade.ts'
import { contentDigest } from '../../../subscription/gateway-launch.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { describeModel, FLASH_PUBLIC as model } from '../../../subscription/profiles/gateway-policy.ts'
import { home, run } from '../0616/harness/e-cli/fixtures.mjs'
import { ownerFixture } from '../0617/owner/fixture.ts'

const id = 'hermes', init = ['init', id, '--write'], remove = ['remove', id]
const read = file => readFileSync(file, 'utf8')

test('Hermes keeps its persistent config.yaml.lock and simultaneous Smart Flash writes are excluded', () => home(async deps => {
  const { directory, file } = configTarget(id, deps)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const theirs = file + '.lock', ours = file + '.smart-flash.lock'
  writeFileSync(theirs, '', { mode: 0o600 })
  const result = await run(init, deps)
  assert.equal(result.ok, true, result.text)
  assert.equal(read(theirs), '')
  assert.equal(existsSync(ours), false)
  writeFileSync(ours, 'busy')
  const original = read(file)
  assert.equal((await run(remove, deps)).error, 'CONFIG_CHANGED')
  assert.equal(read(file), original)
  assert.equal(read(ours), 'busy')
  unlinkSync(ours)
  assert.equal((await run(remove, deps)).ok, true)
  assert.equal(read(theirs), '')
  assert.equal(existsSync(ours), false)
}))

test('a concurrent edit from Hermes still prevents publishing over the edited file', () => home(async deps => {
  const { directory, file } = configTarget(id, deps)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeFileSync(file, 'display:\n  compact: true\n')
  writeFileSync(file + '.lock', '')
  const user = 'display:\n  compact: false\n'
  const result = await run(init, { ...deps, beforePublish: () => writeFileSync(file, user) })
  assert.equal(result.error, 'CONFIG_CHANGED')
  assert.equal(read(file), user)
  assert.equal(read(file + '.lock'), '')
  assert.equal(existsSync(file + '.smart-flash.lock'), false)
}))

test('Hermes 1.1.2 gets the requested output ceiling on all three protocols, including old files', async () => {
  for (const wire of ['chat', 'responses', 'messages']) await home(async deps => {
    const { file } = configTarget(id, deps)
    const base = [...init, '--wire', wire, '--context-window', '128000']
    const flags = [...base, '--max-output-tokens', '16384']
    const key = wire === 'chat' ? 'max_tokens' : 'max_output_tokens'
    assert.equal((await run(base, deps)).ok, true)
    const before = '# My note\n' + read(file)
    writeFileSync(file, before)
    const upgrade = await run(flags, deps)
    assert.equal(upgrade.write?.status, 'updated', upgrade.text)
    assert.equal(read(file + '.bak'), before)
    const next = read(file)
    assert.ok(next.startsWith('# My note\n'))
    const provider = parseYaml(next, id).root.providers.smart_flash
    if (wire === 'messages') assert.deepEqual(provider.extra_headers, { 'x-smart-flash-max-output-tokens': '16384' })
    else assert.deepEqual(provider.extra_body, { [key]: 16384 })
    assert.equal((await run(flags, deps)).write?.status, 'unchanged')
    assert.equal((await run(['doctor', id, '--wire', wire, '--offline'], deps)).checks.at(-1).code, 'OK')
    const edited = next.replace('16384', '16385')
    writeFileSync(file, edited)
    assert.equal((await run(flags, deps)).error, 'CONFIG_CONFLICT')
    assert.equal(read(file), edited)
  })
})

test('upgrading 0.9.2 through the panel preserves notes inside the Hermes provider', async () => {
  for (const wire of ['openai-chat', 'openai-responses', 'anthropic-messages']) {
    const f = await ownerFixture()
    try {
      const power = enabled => f.command({ kind: 'setGatewayEnabled', enabled })
      const { ticket, error } = await f.command({ kind: 'gatewayPreview', harnessId: id, model, wire })
      assert.ok(ticket, error)
      const { clientId } = await f.command({ kind: 'gatewayConnect', ticket })
      const file = configTarget(id, f.deps.connection).file
      const receipt = join(f.root, 'gateway/connection-' + clientId + '.json')
      f.deps.port = f.initial.port
      await power(false)
      const r = JSON.parse(read(receipt))
      const current = read(file)
      const prior = current.replace(/^    extra_(body|headers):\r?\n      [^\n]*\n/m, '')
      assert.notEqual(prior, current)
      const bytes = Buffer.from(prior)
      r.mainDigest = entry(id, { port: r.port, model }, bytes).digest
      r.createdDigest = contentDigest(bytes)
      writeFileSync(receipt, JSON.stringify(r))
      const note = '    # Review the budget before enabling vision\n'
      const annotate = text => text.replace(/^    key_env:.*\n/m, '$&' + note)
        .replace(/^    api_mode:.*/m, '$&  # Keep the protocol')
      assert.ok(annotate(prior).includes(note))
      writeFileSync(file, annotate(prior))
      const [{ connection }] = (await power(true)).clients
      assert.deepEqual([connection.changed, connection.updateFailed], [false, false])
      assert.equal(read(file), annotate(current))
      assert.equal((await f.command({ kind: 'gatewayCheck', clientId })).ok, true)
    } finally { await f.close() }
  }
})

test('only an identified Hermes Messages request with the 128000 default can use the smaller output ceiling', async () => {
  const product = getCatalogProfile('go')
  const row = describeModel(model, [{ product, target: { model: product.flash1214Ids[0] }, contextWindow: 262144, maxOutputTokens: 65536 }], ['messages'])
  const seen = [], budgets = []
  const engine = { async *run(turn) {
    seen.push(turn.controls.maxTokens)
    budgets.push(turn.controls.thinking)
    yield { kind: 'open', index: 0, block: { kind: 'text', value: 'ok' } }
    yield { kind: 'close', index: 0 }
    yield { kind: 'finish', reason: 'stop' }
  } }
  const gw = await createGateway(engine, createFullGatewayOptions({ listModels: () => [row], harnessFor: key => key === 'identified' ? 'hermes' : 'other' }))
  try {
    const ours = gw.issueToken('identified'), other = gw.issueToken('hermes')
    const post = async (token, count, cap, budget) => {
      const response = await fetch(gw.baseUrl + '/v1/messages', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': token, 'user-agent': 'Hermes',
          ...(cap && { 'x-smart-flash-max-output-tokens': cap }) },
        body: JSON.stringify({ model, max_tokens: count, messages: [{ role: 'user', content: 'hi' }],
          ...(budget && { thinking: { type: 'enabled', budget_tokens: budget } }) }),
      })
      const reply = await response.json()
      return [response.status, reply.error?.code]
    }
    assert.equal(row.maxOutputTokens, 65536)
    assert.deepEqual(await post(ours, 128000), [200, undefined])
    assert.deepEqual(await post(ours, 8192), [200, undefined])
    for (const [token, n] of [[other, 128000], [ours, 128001], [ours, 65537], [ours, 0]]) {
      assert.deepEqual(await post(token, n), [400, 'INVALID_MAX_TOKENS'])
    }
    assert.deepEqual(await post(ours, 128000, '16384'), [200, undefined])
    assert.deepEqual(await post(ours, 128000, '384000'), [200, undefined])
    assert.deepEqual(await post(ours, 8192, '16384'), [200, undefined])
    assert.deepEqual(await post(ours, 16384, '4096'), [200, undefined])
    assert.deepEqual(await post(ours, 128001, '4096'), [400, 'INVALID_MAX_TOKENS'])
    assert.equal((await post(other, 16384, '4096'))[0], 400)
    assert.equal((await post(ours, 128000, '16384, 32768'))[0], 400)
    assert.deepEqual(seen, [65536, 8192, 16384, 65536, 8192, 4096])
    for (const [cap, budget] of [[16384, 8000], [8000, 4000], [4096, 2048], [2048, 1024], [1024, 0], [1, 0]]) {
      assert.deepEqual(await post(ours, 128000, String(cap), 8000), [200, undefined])
      assert.equal(seen.at(-1), cap)
      assert.deepEqual(budgets.at(-1), budget ? { type: 'enabled', budget_tokens: budget } : { type: 'disabled' })
    }
    assert.deepEqual(await post(ours, 8000, '4096', 8000), [400, 'INVALID_THINKING_BUDGET'])
    assert.deepEqual(await post(ours, 128000, '4096', 1023), [400, 'INVALID_THINKING_BUDGET'])
    assert.deepEqual(await post(other, 4096, undefined, 8000), [400, 'INVALID_THINKING_BUDGET'])
  } finally { await gw.close() }
})

test('the output ceiling accepts one decimal value and cannot carry routing metadata', () => {
  const header = 'x-smart-flash-max-output-tokens'
  for (const n of ['0', '-1', '1.2', '1e3', ' +1', '', '001', '9007199254740992', '10, 20']) {
    assert.throws(() => validateGatewayHop([header, n]))
  }
  assert.throws(() => validateGatewayHop([header, '1', header.toUpperCase(), '2']))
  assert.throws(() => validateGatewayHop([header, '5', 'x-smart-flash-hop', '1']), /BRIDGE_LOOP/)
  assert.throws(() => validateGatewayHop([header + '-other', '5']), /INVALID_TRACE/)
})
