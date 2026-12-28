import assert from 'node:assert/strict'
import {
  chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { configTarget } from '../../../../../scripts/cli/config-targets.mjs'
import { home, run, secret } from './fixtures.mjs'

const originals = {
  opencode: '{\n "providers": {"existing":{"key":"' + secret + '"}},\n "model":"keep", "n":9007199254740993\n}',
  'codex-cli': '# keep\nmodel = "keep"\n[profiles.work]\nname = "' + secret + '" # keep',
  continue: '# keep\nname: keep\nmodels:\n  - name: local\n    apiKey: "' + secret + '"\n# keep\nnext: keep',
  hermes: 'model:\n  default: keep\nproviders:\n  local:\n    key_env: "' + secret + '"\n# keep\nother: true',
  pi: '{\n "$schema":"keep", "providers":{"other":{"apiKey":"' + secret + '"}}\n}',
  'oh-my-pi': '# keep\nproviders:\n  other:\n    apiKey: "' + secret + '"\n    models:\n      - id: keep\n        name: keep\nnotes: keep',
}
const conflict = {
  opencode: '{"providers":{"smart_flash":{"token":"hidden"}}}',
  'codex-cli': '[model_providers.smart_flash]\nname="different"',
  continue: 'models:\n  - name: Smart Flash\n    apiKey: existing',
  hermes: 'providers:\n  smart_flash:\n    key_env: LOCAL_TOKEN',
  pi: '{"providers":{"smart-flash":{"apiKey":"wrong"}}}',
  'oh-my-pi': 'providers:\n  smart-flash:\n    apiKey: wrong',
}
const write = (id, deps, ...args) => run(['init', id, '--write', '--json', ...args], deps)

export function registerFiles(test) {
  for (const [id, content] of Object.entries(originals)) {
    test(id + ' creates only its own settings, repeat is a no-op, doctor confirms the exact reference', () => home(async deps => {
      const { file, directory } = configTarget(id, deps)
      const preview = await write(id, deps, '--dry-run')
      assert.equal(preview.write?.status, 'dry-run', JSON.stringify(preview))
      assert.deepEqual(readdirSync(deps.homedir), [])
      const result = await write(id, deps)
      assert.equal(result.write?.status, 'created', JSON.stringify(result))
      const created = readFileSync(file, 'utf8')
      assert.ok(created.includes('SMART_FLASH_TOKEN'))
      if (id === 'hermes') {
        assert.match(created, /key_env: "SMART_FLASH_TOKEN"/)
        assert.doesNotMatch(created, /^model:/m)
        assert.match(result.text, /hermes config set model.provider custom:smart_flash/)
        assert.match(result.text, /hermes config set model.default deepseek-v4\.1-flash-1214/)
        assert.doesNotMatch(preview.text, /hermes config set/)
      }
      if (id === 'pi') assert.equal(JSON.parse(created).providers['smart-flash'].apiKey, '$SMART_FLASH_TOKEN')
      if (id === 'opencode') assert.deepEqual(Object.keys(JSON.parse(created)), ['providers'])
      if (id === 'codex-cli') assert.ok(created.startsWith('[model_providers.smart_flash]'))
      if (id === 'continue') assert.match(created, /^name: Smart Flash\nversion: 1\.0\.0\nschema: v1/)
      const dryRepeat = await write(id, deps, '--dry-run')
      assert.equal(dryRepeat.write.status, 'unchanged')
      assert.doesNotMatch(dryRepeat.text, /codex -c|Select |Launch command/)
      const again = await write(id, deps)
      assert.equal(again.write.status, 'unchanged')
      assert.deepEqual(readdirSync(directory), [basename(file)])
      assert.equal((await run(['doctor', id, '--offline'], deps)).ok, true)
      assert.equal((await run(['doctor', id, '--offline', '--port', '10001'], deps)).error, 'CONFIG_CONFLICT')
      assert.equal(readFileSync(file, 'utf8'), created)
      if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
    }))
    test(id + ' preserves BOM, CRLF, comments, secrets and exact backup bytes', () => home(async deps => {
      const { file, directory } = configTarget(id, deps)
      mkdirSync(directory, { recursive: true })
      const original = '\uFEFF' + content.replaceAll('\n', '\r\n')
      writeFileSync(file, original)
      const dry = await write(id, deps, '--dry-run')
      assert.equal(dry.write?.status, 'dry-run', JSON.stringify(dry))
      assert.deepEqual(readdirSync(directory), [basename(file)])
      assert.equal(readFileSync(file, 'utf8'), original)
      const result = await write(id, deps)
      assert.equal(result.write?.status, 'updated', JSON.stringify(result))
      assert.equal(readFileSync(file + '.bak', 'utf8'), original)
      const text = readFileSync(file, 'utf8')
      assert.ok(text.startsWith('\uFEFF') && text.includes(secret) && text.includes('keep'))
      assert.doesNotMatch(text, /(?<!\r)\n/)
      if (id === 'opencode') assert.ok(text.includes('9007199254740993'))
      if (id === 'codex-cli') assert.ok(text.startsWith(original))
      if (id === 'pi') assert.equal(JSON.parse(text.slice(1)).$schema, 'keep')
      if (id === 'hermes') assert.ok(text.startsWith('\uFEFFmodel:\r\n  default: keep'))
      if (id === 'continue') assert.match(text, /# keep\r\n  - name: Smart Flash\r\n[\s\S]+\r\nnext: keep$/)
      if (process.platform !== 'win32') assert.equal(statSync(file + '.bak').mode & 0o777, 0o600)
      assert.equal((await write(id, deps)).write.status, 'unchanged')
      assert.equal(readFileSync(file, 'utf8'), text)
      assert.equal((await write(id, deps, '--port=1')).error, 'CONFIG_CONFLICT')
    }))
    test(id + ' rejects conflicts, pre-existing backups, hard links and non-files', () => home(async deps => {
      const { file, directory } = configTarget(id, deps)
      mkdirSync(directory, { recursive: true })
      writeFileSync(file, conflict[id])
      assert.equal((await write(id, deps)).error, 'CONFIG_CONFLICT')
      assert.equal(readFileSync(file, 'utf8'), conflict[id])
      writeFileSync(file, content)
      writeFileSync(file + '.bak', secret)
      assert.equal((await write(id, deps)).error, 'BACKUP_EXISTS')
      assert.equal(readFileSync(file + '.bak', 'utf8'), secret)
      rmSync(file + '.bak')
      linkSync(file, file + '.link')
      assert.equal((await write(id, deps)).error, 'CONFIG_UNSAFE')
      assert.equal(readFileSync(file, 'utf8'), content)
      rmSync(file)
      mkdirSync(file)
      assert.equal((await write(id, deps)).error, 'CONFIG_UNSAFE')
    }))
  }

  test('fake profile roots respect platform path syntax and overrides cannot escape', () => {
    for (const platform of ['linux', 'darwin', 'win32']) {
      const root = platform === 'win32' ? 'C:\\Users\\fake' : '/users/fake'
      const p = rel => root + (platform === 'win32' ? rel.replaceAll('/', '\\') : rel)
      const env = { CODEX_HOME: p('/private/codex'), XDG_CONFIG_HOME: p('/xdg') }
      const deps = { platform, homedir: root, env }
      for (const [id, path] of Object.entries({
        opencode: '/xdg/opencode/opencode.json', 'codex-cli': '/private/codex/config.toml', continue: '/.continue/config.yaml',
        hermes: platform === 'win32' ? '/AppData/Local/hermes/config.yaml' : '/.hermes/config.yaml',
        pi: '/.pi/agent/models.json', 'oh-my-pi': '/.omp/agent/models.yml',
      })) assert.equal(configTarget(id, deps).file, p(path))
      if (platform === 'win32') {
        env.LOCALAPPDATA = p('/redirected')
        assert.equal(configTarget('hermes', deps).file, p('/redirected/hermes/config.yaml'))
        env.LOCALAPPDATA = 'D:\\outside'
        assert.throws(() => configTarget('hermes', deps), /CONFIG_UNSAFE/)
      }
      for (const value of ['.', p('/../outside'), root, p('/.dsh'), root + '-other']) {
        env.CODEX_HOME = value
        assert.throws(() => configTarget('codex-cli', deps), /CONFIG_UNSAFE/)
      }
    }
  })

  test('omp never writes Pi settings and checks its own model file', () => home(async deps => {
    const pi = configTarget('pi', deps), omp = configTarget('oh-my-pi', deps)
    mkdirSync(pi.directory, { recursive: true })
    writeFileSync(pi.file, originals.pi)
    assert.equal((await write('omp', deps, '--wire', 'messages')).write.status, 'created')
    assert.equal(readFileSync(pi.file, 'utf8'), originals.pi)
    assert.deepEqual(readdirSync(pi.directory), ['models.json'])
    const text = readFileSync(omp.file, 'utf8')
    assert.match(text, /api: "anthropic-messages"/)
    assert.match(text, /apiKey: "SMART_FLASH_TOKEN"/)
    assert.match(text, /auth: "apiKey"/)
    assert.match(text, /reasoning: false\n$/)
    assert.equal((await run(['doctor', 'omp', '--wire', 'messages', '--offline'], deps)).ok, true)
    for (const key of ['PI_CODING_AGENT_DIR', 'PI_CONFIG_DIR', 'OMP_PROFILE']) {
      assert.equal((await write('omp', { ...deps, env: { ...deps.env, [key]: 'other' } })).error, 'CONFIG_CONFLICT')
    }
  }))

  test('a junction or symlink in the client directory is rejected', () => home(async deps => {
    const { directory } = configTarget('continue', deps)
    symlinkSync(deps.homedir, directory, process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal((await write('continue', deps)).error, 'CONFIG_UNSAFE')
    assert.deepEqual(readdirSync(deps.homedir), ['.continue'])
  }))

  test('a link at the target itself is never followed', () => home(async deps => {
    const { directory, file } = configTarget('hermes', deps)
    mkdirSync(directory, { recursive: true })
    const external = join(deps.homedir, 'unrelated')
    if (process.platform === 'win32') {
      mkdirSync(external)
      symlinkSync(external, file, 'junction')
    } else {
      writeFileSync(external, secret)
      symlinkSync(external, file, 'file')
    }
    assert.equal((await write('hermes', deps)).error, 'CONFIG_UNSAFE')
    assert.deepEqual(readdirSync(directory), ['config.yaml'])
  }))

  test('custom Hermes homes stay under the profile and do not change platform defaults', () => home(async deps => {
    deps.env.HERMES_HOME = join(deps.homedir, 'private', 'agent')
    assert.equal((await write('hermes', deps)).write.status, 'created')
    assert.ok(existsSync(join(deps.env.HERMES_HOME, 'config.yaml')))
    assert.deepEqual(readdirSync(deps.homedir), ['private'])
    deps.env.HERMES_HOME = deps.homedir + '-other'
    assert.equal((await write('hermes', deps)).error, 'CONFIG_UNSAFE')
  }))

  test('a workspace or a data root cannot be used as the Codex directory', () => home(async deps => {
    deps.env.CODEX_HOME = join(deps.homedir, 'test-project')
    mkdirSync(join(deps.env.CODEX_HOME, '.git'), { recursive: true })
    assert.equal((await write('codex-cli', deps)).error, 'CONFIG_UNSAFE')
    deps.env.DSH_HOME = join(deps.homedir, 'custom-host')
    deps.env.CODEX_HOME = join(deps.env.DSH_HOME, 'config')
    assert.equal((await write('codex-cli', deps)).error, 'CONFIG_UNSAFE')
    assert.deepEqual(readdirSync(deps.homedir), ['test-project'])
  }))

  test('locked or read-only targets and competing OpenCode files are never overwritten', () => home(async deps => {
    const { directory, file } = configTarget('opencode', deps)
    mkdirSync(directory, { recursive: true })
    writeFileSync(file, '{}')
    writeFileSync(file + 'c', secret)
    assert.equal((await write('opencode', deps)).error, 'CONFIG_CONFLICT')
    rmSync(file + 'c')
    writeFileSync(file + '.lock', 'external')
    assert.equal((await write('opencode', deps)).error, 'CONFIG_CHANGED')
    assert.equal(readFileSync(file + '.lock', 'utf8'), 'external')
    rmSync(file + '.lock')
    chmodSync(file, 0o400)
    try { assert.equal((await write('opencode', deps)).error, 'CONFIG_UNSAFE') } finally { chmodSync(file, 0o600) }
    assert.equal(readFileSync(file, 'utf8'), '{}')
  }))

  for (const raced of [true, false]) test('publication aborts on ' + (raced ? 'edit' : 'failure'), () => home(async deps => {
    const { directory, file } = configTarget('continue', deps)
    mkdirSync(directory)
    writeFileSync(file, originals.continue)
    deps.beforePublish = () => {
      if (!raced) throw Error(secret)
      writeFileSync(file, 'name: newer')
    }
    const result = await write('continue', deps)
    assert.equal(result.error, raced ? 'CONFIG_CHANGED' : 'WRITE_FAILED')
    assert.equal(result.write.published, false)
    assert.ok(result.write.backup.endsWith('.bak'))
    assert.equal(readFileSync(file + '.bak', 'utf8'), originals.continue)
    assert.equal(readFileSync(file, 'utf8'), raced ? 'name: newer' : originals.continue)
    assert.deepEqual(readdirSync(directory).sort(), ['config.yaml', 'config.yaml.bak'])
    assert.equal(existsSync(join(directory, '.lock')), false)
  }))
}
