// A model that can look at pictures. Many coding tools keep pictures back unless their settings say that it can.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseToml, parseYaml } from '../../../scripts/cli/config-blocks.mjs'
import { planPatch } from '../../../scripts/cli/config-patch.mjs'
import { planRemoval } from '../../../scripts/cli/config-remove.mjs'
import { DEFAULT_MODEL as model } from '../../../scripts/cli/usage.mjs'
import { inspectWrite25Entry } from '../../../scripts/cli/write25-remove.mjs'
import { yamlProvider } from '../../../subscription/harness/templates/cli-agents.mjs'
import { getHarness, isWrite30, listHarnesses, renderHarnessPlan } from '../../../subscription/harness/templates/index.mjs'
import { panelLaunch, previousLaunch } from '../../../subscription/harness/templates/launchers.mjs'

const plan = (id, extra) => renderHarnessPlan(id, { port: 18432, model, tokenEnv: 'SMART_FLASH_TOKEN', wire: getHarness(id).defaultWire ?? undefined, ...extra })
const entry = v => v.models[model], first = v => v.models[0]
const both = ['text', 'image'], sees = { attachment: true, modalities: { input: both, output: ['text'] } }

// Where each tool keeps the answer, and what it has to say there.
const files = {
  pi: [v => first(v).input, both], 'oh-my-pi': [v => first(v).input, both], openclaw: [v => first(v).input, both],
  'gajae-code': [v => first(v).input, both],
  opencode: [v => entry(v).capabilities, { input: both, output: ['text'] }],
  octofriend: [v => v.modalities.image.enabled, true],
  'qwen-code': [v => v.generationConfig.modalities, { image: true }],
  'kilo-code': [v => ({ attachment: entry(v).attachment, modalities: entry(v).modalities }), sees],
  'mimo-code': [v => ({ attachment: entry(v).attachment, modalities: entry(v).modalities }), sees],
  zed: [v => v.available_models[0].capabilities.images, true], 'copilot-byok': [v => first(v).vision, true],
  hermes: [v => entry(v).supports_vision, true], goose: [v => first(v).supports_vision, true], crush: [v => first(v).supports_attachments, true],
  droid: [v => v.noImageSupport, false], codebuddy: [v => v.supportsImages, true],
  'kimi-cli': [v => v['models.smart-flash'].capabilities, ['image_in']],
  'mistral-vibe': [v => /^supports_images = true$/m.test(v), true],
  // Without tool_use in the list Continue would lose its tools.
  continue: [v => v.capabilities, ['tool_use', 'image_input']],
}
// These have it in the command or in the text to copy.
const texts = {
  'codex-cli': /features\.view_image=true/, 'copilot-cli': /COPILOT_PROVIDER_VISION='true'/,
  gptel: /:capabilities \(media tool-use\)\n +:mime-types \("image\/jpeg" /, aider: /"supports_vision":true/,
  trae: /^Image input = on$/m, 'cherry-studio': /^Image input = on$/m, nanoclaw: /^OPENCODE_MODEL_INPUT_MODALITIES=image$/m,
  'zoo-code': /^Image Support = on$/m, workbuddy: /"supportsImages": true/,
}
// NanoClaw's OpenCode backend (chat) declares OPENCODE_MODEL_INPUT_MODALITIES; its Claude backend (messages) does not.
const wireOnly = { nanoclaw: ['chat'] }
const hasImageSetting = (id, wire) => (id in files || id in texts) && (!wireOnly[id] || wireOnly[id].includes(wire))

test('every tool with a setting for pictures is told that the model can look at them', () => {
  for (const [id, [read, want]] of Object.entries(files)) for (const wire of getHarness(id).wires) {
    assert.deepEqual(read(plan(id, { wire, images: true }).patch.value), want, id + ' ' + wire)
  }
  for (const [id, text] of Object.entries(texts)) for (const wire of wireOnly[id] ?? getHarness(id).wires) {
    assert.match(plan(id, { wire, images: true }).guide.text, text, id + ' ' + wire)
  }
  const former = plan('opencode', { wire: 'chat', opencodeVersion: 1, images: true, contextWindow: 131072 }).patch.value
  assert.deepEqual(entry(former), { name: model, ...sees, limit: { context: 131072, output: 32000 } })
})

test('without the option every tool gets exactly the settings of before', () => {
  for (const { id, wires, transport } of listHarnesses()) if (transport === 'http') for (const wire of wires) {
    const before = JSON.stringify(plan(id, { wire }))
    for (const images of [undefined, false]) assert.equal(JSON.stringify(plan(id, { wire, images })), before, id)
    // Anything but true is no promise that the model can.
    assert.equal(JSON.stringify(plan(id, { wire, images: 'false' })), before, id)
    assert.equal(JSON.stringify(plan(id, { wire, images: true })) !== before, hasImageSetting(id, wire), id + ' ' + wire)
  }
})

test('the lists in the settings can be read back by the writer', () => {
  const omp = plan('oh-my-pi', { images: true, contextWindow: 131072 }), rows = yamlProvider('smart-flash', omp.patch.value)
  assert.ok(rows.some(row => row.trim() === 'input: [text, image]'))
  assert.deepEqual(parseYaml(['providers:', ...rows, ''].join('\n'), 'oh-my-pi').root.providers['smart-flash'], omp.patch.value)
  const kimi = plan('kimi-cli', { images: true }).guide.snippet
  assert.deepEqual(parseToml(kimi, 'kimi-cli').root.models['smart-flash'].capabilities, ['image_in'])
})

test('the new settings go into a file of the user, and taking them out leaves what it left before', () => {
  const json = '{\n  "theme": "mine"\n}\n', yaml = 'theme: mine\n'
  const mine = { pi: json, 'oh-my-pi': yaml, hermes: yaml, zed: json, openclaw: json,
    continue: 'name: mine\nversion: 1.0.0\nschema: v1\nmodels:\n  - name: Other\n    provider: openai\n    model: other\n' }
  for (const [id, text] of Object.entries(mine)) {
    const [left, before] = [true, false].map(images => {
      const settings = { port: 18432, model, tokenEnvVar: 'SMART_FLASH_TOKEN', wire: getHarness(id).defaultWire, images }, { patch } = renderHarnessPlan(id, settings)
      const { bytes } = planPatch(Buffer.from(text), id, patch, settings)
      // A second write finds its own entry.
      assert.equal(planPatch(bytes, id, patch, settings).status, 'unchanged', id)
      return (isWrite30(id) ? inspectWrite25Entry(bytes, id, settings, () => {}) : planRemoval({ id }, bytes, () => {})).nextBytes.toString()
    })
    assert.equal(left, before, id)
    assert.match(left, /mine/, id)
  }
})

test('the start file of Aider brings the setting along, and only then', () => {
  for (const windows of [false, true]) {
    const [sees, blind] = [true, false].map(images => panelLaunch('aider', plan('aider', { shell: 'sh', images }).guide, model, 'SMART_FLASH_TOKEN', windows).script)
    const text = /\{"openai.*\}\}/.exec(sees)[0]
    assert.deepEqual(JSON.parse(text), { ['openai/' + model]: { supports_vision: true } })
    if (windows) {
      assert.ok(sees.includes('if not defined AIDER_MODEL_METADATA_FILE (dir /a "%~f0.json" >nul 2>&1 || >"%~f0.json" echo ' + text + ')\r\n'))
      assert.ok(sees.includes('set "AIDER_MODEL_METADATA_FILE=%~f0.json"'))
    } else {
      assert.ok(sees.includes('set -C; printf \'%s\\n\' "$_sfJ" > "$0.json"'))
      assert.ok(sees.includes('export AIDER_MODEL_METADATA_FILE="$0.json"'))
    }
    assert.doesNotMatch(blind, /METADATA|vision/)
    assert.equal(previousLaunch(sees), previousLaunch(blind))
  }
  for (const windows of [false, true]) {
    const [sees, blind] = [true, false].map(images => panelLaunch('copilot-cli', plan('copilot-cli', { shell: 'sh', images }).guide, model, 'SMART_FLASH_TOKEN', windows).script)
    assert.equal(previousLaunch(sees), previousLaunch(blind))
  }
})

test('Aider start script creates beside JSON only when absent, verifies content, and never clobbers user edits', () => {
  const windows = sep === '\\'
  const script = panelLaunch('aider', plan('aider', { shell: 'sh', images: true }).guide, model, 'SMART_FLASH_TOKEN', windows).script
  const expected = JSON.stringify({ ['openai/' + model]: { supports_vision: true } }) + (windows ? '\r\n' : '\n')
  const dir = mkdtempSync(join(tmpdir(), 'sf-aider-launch-'))
  try {
    const start = join(dir, windows ? 'sf-aider.cmd' : 'sf-aider'), beside = start + '.json'
    writeFileSync(start, script)
    const stub = join(dir, windows ? 'aider.cmd' : 'aider')
    writeFileSync(stub, windows ? '@echo META=%AIDER_MODEL_METADATA_FILE%\r\n' : '#!/bin/sh\nprintf "META=%s\\n" "${AIDER_MODEL_METADATA_FILE-}"\n')
    if (!windows) { chmodSync(start, 0o700); chmodSync(stub, 0o700) }
    const run = extraEnv => {
      const env = { PATH: dir + (windows ? ';' : ':') + (process.env.PATH ?? ''), SMART_FLASH_TOKEN: 'offline-fixture-token', ...extraEnv }
      delete env.AIDER_MODEL_METADATA_FILE
      if (extraEnv?.AIDER_MODEL_METADATA_FILE) env.AIDER_MODEL_METADATA_FILE = extraEnv.AIDER_MODEL_METADATA_FILE
      return (windows ? execFileSync(process.env.ComSpec ?? 'cmd.exe', ['/c', start], { env, encoding: 'utf8' })
        : execFileSync('/bin/sh', [start], { env, encoding: 'utf8' })).trim()
    }
    // 1. Preset AIDER_MODEL_METADATA_FILE skips creating beside JSON.
    assert.equal(run({ AIDER_MODEL_METADATA_FILE: join(dir, 'custom.json') }), 'META=' + join(dir, 'custom.json'))
    assert.equal(existsSync(beside), false)
    // 2. Missing beside JSON is created and exported.
    assert.equal(run(), 'META=' + beside)
    assert.equal(readFileSync(beside, 'utf8'), expected)
    // 3. Existing matching beside JSON is reused without error.
    assert.equal(run(), 'META=' + beside)
    // 4. User-edited beside JSON with unset AIDER_MODEL_METADATA_FILE is preserved untouched and not exported.
    const mine = '{"mine":true}\n'
    writeFileSync(beside, mine)
    assert.equal(run(), 'META=')
    assert.equal(readFileSync(beside, 'utf8'), mine)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
