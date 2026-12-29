// Hermes sends titles, summaries, sub-agents and retries wherever the user's own settings say, also after it is connected here.
// The card then names those settings. It never shows an address, a key or the name of the service.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { model, ownerFixture } from '../0617/owner/fixture.ts'

const own = `model:
  default: other-model
auxiliary:
  transient_retries: 2
  vision:
    provider: "auto"
    model: ""
    base_url: ""
  compression:
    provider: openrouter
    model: "google/gemini-2.5-flash"
  approval:
    base_url: "https://private.example/v1"
    api_key: "sk-private"
  title_generation:
    provider: custom:smart_flash
  monitor:
    provider: main
    fallback_chain:
      - provider: nous
        model: x
delegation:
  provider: ""
fallback_providers:
  - provider: anthropic
    model: claude-sonnet-4-6
`
async function connected(t, config) {
  const home = mkdtempSync(join(tmpdir(), 'sf-hermes-')), file = join(home, '.hermes', 'config.yaml')
  mkdirSync(join(home, '.hermes'), { mode: 0o700 })
  if (config) writeFileSync(file, config, { mode: 0o600 })
  const f = await ownerFixture({ connection: { homedir: home, env: { HERMES_HOME: join(home, '.hermes') }, windows: false } })
  t.after(async () => { await f.close(); rmSync(home, { recursive: true, force: true }) })
  const plan = await f.command({ kind: 'gatewayPreview', harnessId: 'hermes', model, wire: 'openai-chat' })
  assert.ok((await f.command({ kind: 'gatewayConnect', ticket: plan.ticket })).ok)
  const card = async () => (await f.command({ kind: 'gatewayStatus' })).clients.at(-1).connection
  return { card, file }
}

test('the card names the Hermes settings that still go to another service, and nothing else from them', async t => {
  const { card, file } = await connected(t, own), now = await card()
  assert.deepEqual(now.elsewhere, ['auxiliary.compression', 'auxiliary.approval', 'auxiliary.monitor', 'fallback_providers'])
  assert.doesNotMatch(JSON.stringify(now), /openrouter|private|anthropic|nous/)
  // Gone as soon as the user takes them out.
  writeFileSync(file, 'auxiliary:\n  vision:\n    provider: auto\nfallback_model:\n  provider: ""\nfallback_providers: []\n')
  assert.equal((await card()).elsewhere, undefined)
  writeFileSync(file, 'fallback_model:\n  provider: nous\n  model: y\ndelegation:\n  provider: openrouter\n')
  assert.deepEqual((await card()).elsewhere, ['fallback_model', 'delegation'])
  // Plain string entries in fallback_model / fallback_providers are also detected without leaking their values.
  writeFileSync(file, 'fallback_model: "openai/gpt-4o"\nfallback_providers:\n  - "anthropic/claude-sonnet-4-6"\n')
  const strings = await card()
  assert.deepEqual(strings.elsewhere, ['fallback_providers', 'fallback_model'])
  assert.doesNotMatch(JSON.stringify(strings), /openai|gpt-4o|anthropic|claude-sonnet/)
  writeFileSync(file, 'fallback_model: "auto"\nfallback_providers:\n  - "main"\n  - "custom:smart_flash"\n  - ""\n')
  assert.equal((await card()).elsewhere, undefined)
  writeFileSync(file, 'a: [{b: c}]\n')
  assert.equal((await card()).elsewhere, undefined)
})

test('a Hermes without settings of its own gets no such sentence', async t => {
  assert.equal((await (await connected(t)).card()).elsewhere, undefined)
})
