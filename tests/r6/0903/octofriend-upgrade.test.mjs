import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { configTarget } from '../../../scripts/cli/config-targets.mjs'
import { planRemoval } from '../../../scripts/cli/config-remove.mjs'
import { parseOctofriend } from '../../../scripts/cli/octofriend-json.mjs'
import { createConnections } from '../../../subscription/gateway-connect.ts'
import { tokenVariable } from '../../../subscription/gateway-contract.ts'
import { openGrants } from '../../../subscription/gateway-grants.ts'
import { contentDigest } from '../../../subscription/gateway-launch.ts'
import { entry } from '../../../subscription/gateway-upgrade.ts'
import { renderHarnessPlan } from '../../../subscription/harness/templates/index.mjs'
import { home } from '../0616/harness/e-cli/fixtures.mjs'

const id = 'octofriend', model = 'deepseek-v4.1-flash-1214', port = 18432
const opts = { port, model, wire: 'chat', tokenEnvVar: tokenVariable(id), lang: 'en' }
const item = renderHarnessPlan(id, opts).patch.value

test('a 0.9.2 Octofriend receipt repairs the missing name even though the model digest stays the same', async () => {
  for (const style of ['fresh', 'note', 'mine']) await home(async deps => {
    const dir = join(deps.homedir, 'gateway'), file = configTarget(id, deps).file
    mkdirSync(dir, { mode: 0o700 })
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const grants = openGrants(dir)
    const { clientId } = grants.create({ harnessId: id, wire: 'openai-chat', model }, grants.issuer.issue)
    const text = JSON.stringify({ models: [item] }, null, 2) + '\n'
    const receipt = { owned: true, created: true, target: '~/.config/octofriend/octofriend.json5', port, contextWindow: 128000,
      mainDigest: entry(id, opts, Buffer.from(text)).digest, createdDigest: contentDigest(text) }
    writeFileSync(join(dir, 'connection-' + clientId + '.json'), JSON.stringify(receipt))
    const before = style === 'note' ? text.replace('{', '{ // a,b') : style === 'mine' ? text.replace('{', '{ "yourName": "Alex",') : text
    writeFileSync(file, before)
    const panel = createConnections(dir, { ...deps, windows: false })
    panel.restore(grants)
    await panel.refresh(grants, () => true, () => false)
    const after = readFileSync(file, 'utf8')
    assert.equal(parseOctofriend(after).root.yourName, style === 'mine' ? 'Alex' : 'unknown')
    if (style === 'note') assert.match(after, /\/\/ a,b/)
    if (style === 'mine') assert.equal(after, before)
    await panel.refresh(grants, () => true, () => false)
    assert.equal(readFileSync(file, 'utf8'), after)
    assert.equal(panel.list(grants)[0].connection.changed, false)
  })
})

test('removing an old Octofriend model does not treat a comma inside a JSON5 comment as a separator', () => {
  const owned = 'models: [' + JSON.stringify(item) + ',]'
  for (const text of ['{ vim: true // a, b\n, ' + owned + ', }', '{ /* a, b */ ' + owned + ', theme: "dark" }', '{ // a, b\n' + owned + ', }']) {
    const result = planRemoval({ id, port }, Buffer.from(text))
    assert.equal(result.status, 'removed')
    assert.match(result.nextBytes.toString(), /a, b/)
    const { models, ...rest } = parseOctofriend(text).root
    assert.deepEqual(parseOctofriend(result.nextBytes.toString()).root, rest)
  }
})
