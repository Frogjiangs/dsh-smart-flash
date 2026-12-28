import assert from 'node:assert/strict'
import test from 'node:test'
import { planPatch } from '../../../scripts/cli/config-patch.mjs'
import { planRemoval } from '../../../scripts/cli/config-remove.mjs'
import { renderHarnessPlan } from '../../../subscription/harness/templates/index.mjs'

const settings = { port: 18432, model: 'flash', tokenEnvVar: 'SMART_FLASH_X_TOKEN' }
function write(id, original) {
  const options = { ...settings, wire: id === 'codex-cli' ? 'responses' : 'chat' }
  return planPatch(original, id, renderHarnessPlan(id, options).patch, options)
}
const remove = (id, text) => planRemoval({ id }, Buffer.from(text), () => {})

test('a provider written with dotted keys or a single inline assignment is removed once', () => {
  const own = 'base_url = "http://localhost:18432"'
  const before = '\uFEFF# mine\r\n[models.providers]\r\n"mine.one".name = "keep"\r\n'
  for (const row of ['smart_flash.' + own, '"smart_flash" = { ' + own + ' }']) {
    assert.equal(remove('deepagents', before + row + '\r\n').nextBytes.toString(), before)
  }
  // A single inline table containing two providers has no row we can cut safely.
  assert.throws(() => remove('deepagents', 'models.providers = { mine = {}, smart_flash = { ' + own + ' } }'), /CONFIG_CONFLICT/)
})

test('unrelated valid TOML rows survive a complete Codex round trip byte for byte', () => {
  for (const row of [
    'model_providers.mine.name = "keep"',
    '"model_providers"."mine.one".key = "keep"',
    'when = 1979-05-27 07:32:00.999-07:00',
    'notes = """escaped \\""" and [mine] # still a string"""',
    'notes = """a final quote""""',
    "notes = '''two final quotes'''''",
    '"\\U0001F30F" = "earth"',
  ]) {
    const original = Buffer.from('\uFEFF' + row + '\r\n# mine\r\n')
    const added = write('codex-cli', original)
    assert.deepEqual(remove('codex-cli', added.bytes).nextBytes, original, row)
  }
})

test('an example from the old version inside a string is never an upgrade target', () => {
  const current = write('codex-cli').bytes.toString()
  const old = current + 'request_max_retries = 0\nstream_max_retries = 0\n'
  const mine = "example = '''\n" + old + "'''\n"
  assert.equal(write('codex-cli', Buffer.from(mine + current)).bytes.toString(), mine + current)
  assert.equal(write('codex-cli', Buffer.from(mine + old)).bytes.toString(), mine + current)
})

test('disconnect keeps comments added around and inside the generated TOML', () => {
  const body = write('deepagents').bytes.toString().replace('base_url =', '# before\nbase_url =')
    .replace('["flash"]', '[\n  "flash", # selected\n]').replace('true\n', 'true # tools\n')
  assert.equal(remove('deepagents', body).nextBytes.toString(), '# before\n# selected\n# tools\n')
})

test('Cline keeps local settings outside its provider even without a second login', () => {
  const config = JSON.parse(write('cline').bytes)
  config.modes = { plan: { provider: 'mine' } }
  config.custom = 'keep'
  const next = remove('cline', JSON.stringify(config)).nextBytes
  assert.ok(next)
  assert.deepEqual(JSON.parse(next).modes, config.modes)
  assert.equal(JSON.parse(next).custom, 'keep')
  assert.equal(write('cline', next).status, 'updated')
})
