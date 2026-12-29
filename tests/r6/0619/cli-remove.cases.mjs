import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { planRemoval, removable } from '../../../scripts/cli/config-remove.mjs'
import { runRemove } from '../../../scripts/cli/remove-cmd.mjs'
import { configTarget } from '../../../scripts/cli/config-targets.mjs'
import { planPatch } from '../../../scripts/cli/config-patch.mjs'
import { DEFAULT_MODEL, formats } from '../../../scripts/cli/usage.mjs'
import { runCli } from '../../../scripts/smart-flash-cli.mjs'
import { getHarness, isWrite30, renderHarnessPlan } from '../../../subscription/harness/templates/index.mjs'

const ids = Object.keys(formats).filter(id => !isWrite30(id)), whole = ['goose', 'junie-cli', 'mistral-vibe', 'cline', 'mini-swe-agent'], lists = ['qwen-code', 'droid', 'codebuddy', 'nanocoder', 'copilot-byok', 'octofriend']
const secret = 'private-fixture-值', connector = 'C:/Apps/DSH-Smart-Flash-Lab/connector/current/dsh-bridge.mjs'
const container = {
  opencode: 'providers', pi: 'providers', crush: 'providers', 'kilo-code': 'provider', 'mimo-code': 'provider', 'command-code': 'provider',
  'qwen-code': 'modelProviders.openai', droid: 'customModels', codebuddy: 'models', nanocoder: 'nanocoder.providers',
  octofriend: 'models', nullclaw: 'models.providers',
  // VS Code keeps a bare list.
  'copilot-byok': '',
}
const bare = id => container[id] === ''
// Added by the user and by Harness Bridge after init, in the style of each client. The second text is what init leaves above it.
const tables = group => ['\n# mine\n[' + group + '.other]\nkey = "' + secret + '"\n\n[mcp_servers.dsh-bridge]\ncommand = "node"\nargs = ["' + connector + '"]\n', '']
const servers = '  dsh-bridge:\n    command: "node"\n    args:\n      - "' + connector + '"\n'
const later = {
  'codex-cli': tables('model_providers'), 'kimi-cli': tables('models'), 'grok-build': tables('model'), codewhale: tables('providers'),
  'open-interpreter': tables('model_providers'), deepagents: tables('models.providers'), jcode: tables('providers'),
  hermes: ['  other:\n    api_key: "' + secret + '" # mine\nmcp_servers:\n' + servers, 'providers:\n'],
  'oh-my-pi': ['  other:\n    apiKey: "' + secret + '"\n    models: []\nmcp_servers:\n' + servers, 'providers:\n'],
  'gajae-code': ['  other:\n    apiKey: "' + secret + '" # mine\nmcp_servers:\n' + servers, 'providers:\n'],
  'docker-agent': ['  other:\n    token_key: "' + secret + '" # mine\nmcp_servers:\n' + servers, 'providers:\n'],
  continue: ['  - name: Other\n    apiKey: "' + secret + '"\nmcpServers:\n  - name: dsh-bridge\n    command: "node"\n',
    'name: Smart Flash\nversion: 1.0.0\nschema: v1\nmodels:\n'],
}
function set(value, path, leaf) {
  const keys = path.split('.'), last = keys.pop()
  keys.reduce((box, key) => box[key] ??= {}, value)[last] = leaf
  return value
}
const mine = key => ({ id: key, name: key, nickname: key, model: key, models: [key], note: secret })
const box = (id, rows) => lists.includes(id) ? rows.map(row => row[1]) : Object.fromEntries(rows)
/** User and Bridge settings around the entry (if any), which sits `before` places into its container. */
function surround(id, entry, before) {
  const rows = ['one', 'two'].map(key => [key, mine(key)]), bridge = { 'dsh-bridge': { command: 'node', args: [connector] } }
  if (entry) rows.splice(before, 0, entry)
  if (bare(id)) return box(id, rows)
  const value = set({ model: 'keep', theme: { a: [1, {}] } }, container[id], box(id, rows))
  return Object.assign(value, id === 'opencode' ? { mcp: { servers: bridge } } : { mcpServers: bridge })
}
function init(id, text, opts) {
  const all = { lang: 'en', port: 18432, model: DEFAULT_MODEL, tokenEnvVar: 'SMART_FLASH_TOKEN', wire: getHarness(id).wires[0], ...opts }
  return planPatch(text === undefined ? undefined : Buffer.from(text), id, renderHarnessPlan(id, all).patch, all).bytes.toString()
}
const entryOf = (id, text = init(id, bare(id) ? '[]' : '{}')) =>
  Object.entries(bare(id) ? JSON.parse(text) : container[id].split('.').reduce((value, key) => value[key], JSON.parse(text)))[0]
const remove = (id, text) => planRemoval({ id }, Buffer.from(text))
const removed = (...args) => remove(...args).nextBytes.toString()
const refuse = (id, text, message) => assert.throws(() => remove(id, text), { message }, id + ' ' + text)
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const read = file => readFileSync(file, 'utf8')
/** Every path below a folder with its bytes and times. */
const tree = dir => readdirSync(dir, { recursive: true, withFileTypes: true }).map(item => {
  const file = join(item.parentPath, item.name), stat = statSync(file, { bigint: true })
  return [file, stat.mtimeNs, stat.ctimeNs, item.isFile() && read(file)]
}).sort()
async function sandbox(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'smart-flash-remove-')), homedir = join(dir, 'home'), env = { SMART_FLASH_TOKEN: 'Z'.repeat(43) }
  async function go(client, opts) {
    const result = await runRemove({ client, home: homedir, env, ...opts }), all = JSON.stringify(result)
    assert.ok(!all.includes(secret) && !all.includes(JSON.stringify(dir).slice(1, -1)), 'private data in the output')
    assert.equal(/[\u2e80-\u9fff\uff00-\uffef]/.test(result.text), opts?.lang === 'zh', result.text)
    return result
  }
  try {
    mkdirSync(homedir)
    await fn({ dir, homedir, go, cli: (...args) => runCli(args, { homedir, env }), file: id => configTarget(id, { homedir, env }).file })
  } finally { rmSync(dir, { recursive: true, force: true }) }
  assert.ok(!existsSync(dir))
}

export function registerCliRemove(test) {
  test('remove covers the 30 clients outside write30 of init --write', () => {
    assert.deepEqual([removable.length, removable.toSorted()], [30, ids.toSorted()])
    for (const id of ids) assert.deepEqual(planRemoval({ id }, undefined), { status: 'absent', nextBytes: undefined, changed: false, paths: [] })
    assert.throws(() => planRemoval({ id: 'warp' }, undefined), { message: 'WRITE_UNSUPPORTED' })
  })

  for (const id of ids) test(id + ' survives init, later edits, dry run, remove, repeat, doctor and init again', () => sandbox(async ({ homedir, go, cli, file }) => {
    const target = file(id), own = whole.includes(id), beside = join(dirname(target), 'mine' + extname(target))
    assert.deepEqual([(await go(id)).write.status, readdirSync(homedir)], ['absent', []])
    assert.equal((await cli('init', id, '--write')).write.status, 'created')
    const created = read(target), text = entry => JSON.stringify(surround(id, entry, 1), null, 2) + '\n'
    const [before, after] = own ? [created] : Object.hasOwn(container, id) ? [text(entryOf(id, created)), text()] : [created + later[id][0], later[id].toReversed().join('')]
    put(target, before)
    put(beside, secret)
    const seen = tree(homedir), dry = await go(id, { dryRun: true })
    assert.deepEqual([dry.ok, dry.write.status, dry.write.action], [true, 'dry-run', own ? 'deleted' : 'removed'], dry.text)
    assert.deepEqual(tree(homedir), seen)
    const result = await go(id, { lang: 'zh' })
    assert.deepEqual([result.ok, result.write.status], [true, own ? 'deleted' : 'removed'], result.text)
    assert.equal(own ? existsSync(target) : read(target), own ? false : after)
    assert.deepEqual([read(target + '.remove.bak'), read(beside)], [before, secret])
    assert.deepEqual(readdirSync(dirname(target)).filter(name => /\.lock$|^\.smart-flash-/.test(name)), [])
    const kept = tree(homedir)
    for (const dryRun of [false, true]) assert.equal((await go(id, { dryRun })).write.status, 'absent')
    assert.deepEqual(tree(homedir), kept)
    assert.equal((await cli('doctor', id, '--offline')).checks.find(item => item.id === id).code, 'CONFIG_MISSING')
    assert.equal((await cli('init', id, '--write')).write.status, own ? 'created' : 'updated')
    assert.equal((await cli('doctor', id, '--offline')).ok, true)
    if (!own) assert.ok(read(target).includes(secret) && (bare(id) || read(target).includes('dsh-bridge')))
  }))

  test('init then remove restores the exact original bytes on every wire, with CRLF and BOM', () => {
    const originals = {
      toml: ['', 'a = 1 # keep\n', '# only a note\n\n[mcp_servers.dsh-bridge]\nargs = ["x"]\n\n'],
      yaml: ['x: 1 # keep\nproviders:\n  other:\n    a: "1"\n\n# note\nmodel:\n  b: 2\n', '# keep\na: 1\n', 'providers: {}\na: 1\n', 'providers: {}  # none yet\n'],
      'copilot-byok': ['[]', '[]\n', '[{"name":"Mine","models":[]}]', '[\n\t{\n\t\t"name": "Mine",\n\t\t"models": []\n\t}\n]'],
      continue: ['name: Me\nmodels: # list\n  - name: Other\n    model: x\n\n# note\nrules:\n  - a\n', 'name: Me\n'],
    }
    let count = 0
    for (const id of ids) for (const wire of getHarness(id).wires) for (const opencodeVersion of id === 'opencode' && wire === 'chat' ? [1, 2] : [2]) {
      const opts = { wire, opencodeVersion, ...(wire === 'gemini' && { model: 'gemini-x' }) }
      const key = opencodeVersion === 1 ? 'provider' : container[id] || undefined, user = key && { a: [1], ...set({}, key, box(id, [['u', mine('u')]])) }
      if (whole.includes(id)) assert.equal(remove(id, init(id, undefined, opts)).status, 'would-delete-whole-file')
      else for (const text of originals[id] ?? originals[formats[id]] ?? ['{}', '{"a":1}', '{\n  "a": 1\n}\n', JSON.stringify(user),
        JSON.stringify(user, null, 2) + '\n', ...(lists.includes(id) ? [] : [JSON.stringify({ [key]: {}, a: 1 }, null, 2)])]) {
        for (const bom of ['', '\uFEFF']) for (const nl of ['\n', '\r\n']) {
          const original = bom + text.replaceAll('\n', nl), added = init(id, original, opts)
          assert.deepEqual([added === original, remove(id, original).status], [false, 'absent'])
          assert.equal(removed(id, added), original, id + ' ' + wire + '\n' + added)
          count++
        }
      }
    }
    assert.ok(count > 400, String(count))
  })

  test('an entry can be first, last or alone, edited, and in any indentation', () => {
    for (const id of Object.keys(container)) for (const indent of [0, 2, '\t']) for (const before of [0, 1, 2]) {
      const [key, value] = entryOf(id), entry = [key, id === 'nullclaw' ? value : { ...value, note: 'edited', limit: { output: 1 } }], text = value => JSON.stringify(value, null, indent)
      assert.equal(removed(id, text(surround(id, entry, before))), text(surround(id)))
      assert.equal(removed(id, text(bare(id) ? box(id, [entry]) : set({ z: 0 }, container[id], box(id, [entry])))), text(bare(id) ? [] : { z: 0 }))
    }
    const both = { provider: { smart_flash: entryOf('kilo-code')[1], a: 1 }, providers: { b: 2, smart_flash: entryOf('opencode')[1] } }
    const { nextBytes, paths } = remove('opencode', JSON.stringify(both))
    assert.deepEqual([JSON.parse(nextBytes), paths], [{ provider: { a: 1 }, providers: { b: 2 } }, ['provider.smart_flash', 'providers.smart_flash']])
    const toml = init('codex-cli', 'a = 1\n') + '# inside\nb = 1\n\n[model_providers.smart_flash.http_headers]\nx = "1"\n\n# after\n[b]\nc = 1\n'
    assert.equal(removed('codex-cli', toml), 'a = 1\n\n# after\n[b]\nc = 1\n')
    assert.equal(remove('continue', init('continue')).status, 'would-delete-whole-file')
    assert.equal(removed('continue', init('continue').replace('models:', 'models: # mine')), 'name: Smart Flash\nversion: 1.0.0\nschema: v1\n# mine\n')
    assert.equal(removed('hermes', init('hermes', 'a: 1\n') + '  # below\n  b:\n    x: 1\r\n'), 'a: 1\nproviders:\n  # below\n  b:\n    x: 1\r\n')
  })

  test('malformed input and look-alike entries are refused', () => {
    const broken = { json: ['{', '[]', '{"a":1,"a":2}', '{"a":1} /* unclosed', '{"a":1e999}'], toml: ['a = ', '[a', 'a = 1\na = 2\n', 'a = """\n'], yaml: ['a: [', '- a\n', 'a: |\n  x\n', '\ta: 1\n'] }
    for (const id of ids) {
      if (formats[id] === 'json') {
        const commented = '{"a":1} // note'
        if (id === 'octofriend') {
          const plan = remove(id, commented)
          assert.equal(plan.status, 'absent')
          assert.equal(plan.nextBytes.toString(), commented)
        } else refuse(id, commented, 'CONFIG_INVALID')
      }
      for (const text of [...broken[formats[id]].map(text => bare(id) && text === '[]' ? '{}' : text), 'a\0', 'a\rb', ' '.repeat(1024 * 1024 + 1)]) refuse(id, text, 'CONFIG_INVALID')
      const bytes = Buffer.from(init(id))
      bytes[bytes.indexOf('127.0.0.1')] = 0xff
      assert.throws(() => planRemoval({ id }, bytes), { message: 'CONFIG_INVALID' }, id)
      for (const host of ['s://x.com', '://127.0.0.1.x.com', '://127.0.0.1@x.com']) refuse(id, init(id).replaceAll('://127.0.0.1:18432', host), 'CONFIG_CONFLICT')
    }
    for (const id of ['goose', 'junie-cli']) refuse(id, '{"name":"mine"}', 'CONFIG_CONFLICT')
    // A second model is legal TOML. It makes this a shared file, so removing the whole file conflicts.
    for (const table of ['[[models]]', '[a]']) refuse('mistral-vibe', init('mistral-vibe') + table + '\nb = 1\n', 'CONFIG_CONFLICT')
  })

  test('unsafe locations and refused files keep every byte', () => sandbox(async ({ dir, homedir, go, file }) => {
    const outside = join(dir, 'outside')
    put(join(outside, 'config.toml'), init('codex-cli'))
    async function check(client, error, opts) {
      const seen = tree(dir)
      for (const lang of ['en', 'zh']) for (const dryRun of [true, false]) assert.equal((await go(client, { lang, dryRun, ...opts })).error, error, client)
      assert.deepEqual(tree(dir), seen)
    }
    for (const [id, name] of [['codex-cli', 'CODEX_HOME'], ['crush', 'XDG_CONFIG_HOME'], ['crush', 'XDG_DATA_HOME']]) await check(id, 'CONFIG_UNSAFE', { env: { [name]: outside } })
    await check('opencode', 'CONFIG_CONFLICT', { env: { OPENCODE_CONFIG: join(outside, 'x.json') } })
    await check('warp', 'WRITE_UNSUPPORTED')
    symlinkSync(outside, join(homedir, '.codex'), 'junction')
    await check('codex-cli', 'CONFIG_UNSAFE')
    put(file('kimi-cli'), 'x = 1\n')
    linkSync(file('kimi-cli'), join(outside, 'second-name'))
    await check('kimi-cli', 'CONFIG_UNSAFE')
    for (const [id, text, error] of [['hermes', 'a: [', 'CONFIG_INVALID'], ['goose', '{"name":"mine"}', 'CONFIG_CONFLICT']]) {
      put(file(id), text)
      await check(id, error)
    }
    // kilo.json is read first, but the entry is in the second file. "Not configured" would be wrong.
    put(file('kilo-code'), '{}')
    put(join(dirname(file('kilo-code')), 'kilo.jsonc'), init('kilo-code'))
    await check('kilo-code', 'CONFIG_CONFLICT')
    // Windows allows file links only with extra rights. A folder in place of the file is refused as well.
    mkdirSync(dirname(file('pi')), { recursive: true })
    try { symlinkSync(join(outside, 'config.toml'), file('pi')) } catch { mkdirSync(file('pi')) }
    await check('pi', 'CONFIG_UNSAFE')
  }))

  test('backups are never replaced and a concurrent edit wins', () => sandbox(async ({ go, cli, file }) => {
    const target = file('codex-cli'), original = 'model_provider = "smart_flash"\n'
    put(target, original)
    assert.equal((await cli('init', 'codex-cli', '--write')).write.status, 'updated')
    const newer = read(target) + '# newer\n', raced = await go('codex-cli', { beforePublish: () => writeFileSync(target, newer) })
    assert.deepEqual([raced.error, raced.write.published, read(target)], ['CONFIG_CHANGED', false, newer])
    for (const dryRun of [true, false]) assert.equal((await go('codex-cli', { dryRun })).error, 'BACKUP_EXISTS')
    rmSync(target + '.remove.bak')
    const { write, text } = await go('codex-cli')
    assert.deepEqual([write.status, read(target), read(target + '.bak'), read(target + '.remove.bak')], ['removed', original + '# newer\n', original, newer])
    assert.match(text, /still refers to Smart Flash[^]*move ~\/\.codex\/config\.toml\.bak/)
  }))

  test('the smart-flash remove command', () => sandbox(async ({ cli, file }) => {
    await cli('init', 'pi', '--write')
    assert.equal((await cli('remove', 'PI', '--dry-run')).write.action, 'removed')
    const { command, lang, write } = await cli('remove', 'pi', '--lang', 'zh')
    assert.deepEqual([command, lang, write.status, read(file('pi'))], ['remove', 'zh', 'removed', '{}\n'])
    const refused = [['harness'], ['harness', 'nope'], ['WRITE_UNSUPPORTED', 'warp'], ['args', 'pi', '--write'], ['args', 'pi', 'x']]
    for (const [error, ...args] of refused) assert.equal((await cli('remove', ...args)).error, error)
    assert.match((await cli('remove', '--help')).text, /smart-flash remove <harness> \[--dry-run\]/)
  }))
}
