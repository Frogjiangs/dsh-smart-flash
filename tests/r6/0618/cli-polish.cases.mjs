import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { configTarget } from '../../../scripts/cli/config-targets.mjs'
import { blockingFiles, mentionsSmartFlash, skipCode, variants, verdict } from '../../../scripts/cli/doctor-skip-policy.mjs'
import { getHarness, renderHarnessPlan } from '../../../subscription/harness/templates/index.mjs'
import { home, run } from '../0616/harness/e-cli/fixtures.mjs'

const cjk = /[\u3400-\u9fff]/
const put = (id, deps, text, name) => {
  const { directory, file } = configTarget(id, deps)
  mkdirSync(directory, { recursive: true })
  writeFileSync(name ? join(directory, name) : file, text)
  return file
}
const local = async (id, deps) => {
  const result = await run(['doctor', '--offline'], deps)
  return { ok: result.ok, ...result.checks.find(item => item.id === id) }
}
const named = async (id, deps) => (await run(['doctor', id, '--offline'], deps)).error

// Valid for the client, outside the subset that --write can edit.
const unsupported = {
  pi: ['{\n  // local server\n  "providers": {}\n}'],
  hermes: ['agent:\n  prompt: |\n    several\n    lines\n', 'home: ~\n', 'cli: ["a", 1]\n'],
  continue: ['models: []\n', 'name: x\nrules:\n  - >-\n    folded\n    text\n'],
  opencode: ['{\n  /* theme */ "theme": "x",\n}'],
}
// The same files after a manual setup.
const mention = {
  pi: '{ // x\n "providers": {"smart-flash": {}} }',
  hermes: 'providers:\n  smart_flash:\n    note: |\n      text\n', continue: 'models: [{name: Smart Flash}]\n',
  opencode: '{ /* x */ "providers": {"smart_flash": {}} }',
}

export function registerCliPolish(test) {
  for (const [id, texts] of Object.entries(unsupported)) {
    test('doctor skips unsupported ' + id + ' syntax only while Smart Flash is absent', () => home(async deps => {
      for (const text of texts) {
        put(id, deps, text)
        const { ok, state, code } = await local(id, deps)
        assert.deepEqual({ ok, state, code }, { ok: true, state: 'skip', code: 'CONFIG_MISSING' }, text)
        assert.equal(await named(id, deps), 'CONFIG_INVALID', text)
      }
      put(id, deps, mention[id])
      const { ok, state, code } = await local(id, deps)
      assert.deepEqual({ ok, state, code }, { ok: false, state: 'fail', code: 'CONFIG_INVALID' })
      assert.equal(await named(id, deps), 'CONFIG_INVALID')
    }))
  }

  test('a second OpenCode file and custom locations are skipped unless they mention Smart Flash', () => home(async deps => {
    const file = put('opencode', deps, '{ "theme": "x" } // comment', 'opencode.jsonc')
    assert.deepEqual((await local('opencode', deps)).code, 'CONFIG_MISSING')
    assert.equal(await named('opencode', deps), 'CONFIG_CONFLICT')
    writeFileSync(file + 'c', '{ "providers": { "smart_flash": {} } }')
    assert.deepEqual((await local('opencode', deps)).state, 'fail')
    for (const [id, name] of [['pi', 'PI_CODING_AGENT_DIR'], ['continue', 'CONTINUE_GLOBAL_DIR'], ['goose', 'GOOSE_PATH_ROOT']]) {
      const moved = { ...deps, env: { ...deps.env, [name]: join(deps.homedir, 'other') } }
      const check = (await run(['doctor', '--offline', '--lang=zh'], moved)).checks.find(item => item.id === id)
      assert.deepEqual([check.state, check.code], ['skip', 'CONFIG_UNCHECKED'])
      assert.match(check.action, /指定客户端名称/)
      assert.equal(await named(id, moved), 'CONFIG_CONFLICT')
    }
    symlinkSync(join(deps.homedir, '.config'), join(deps.homedir, '.codex'), process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal((await local('codex-cli', deps)).code, 'CONFIG_UNCHECKED')
    assert.equal(await named('codex-cli', deps), 'CONFIG_UNSAFE')
  }))

  test('the skip policy reads raw bytes and keeps mixed results strict', () => {
    for (const text of ['smart_flash', 'x "smart-flash" y', '- name: Smart Flash', 'SMART_FLASH_TOKEN']) {
      assert.ok(mentionsSmartFlash(Buffer.from(text)) && mentionsSmartFlash(Buffer.from('\uFEFF' + text, 'utf16le')))
    }
    for (const text of ['', 'smart', 'flash', 'smart\nflash', 'deepseek-flash']) assert.ok(!mentionsSmartFlash(Buffer.from(text)))
    const target = { file: 'a', competing: ['b'], legacy: ['c'] }
    const files = { a: 'x', b: 'y', c: 'smart-flash' }
    const read = (alone, file) => {
      assert.deepEqual([alone.competing, alone.legacy, alone.guards], [[], [], []])
      return { bytes: files[file] && Buffer.from(files[file]) }
    }
    assert.equal(skipCode(() => target, read), undefined)
    delete files.c
    assert.equal(skipCode(() => target, read), 'CONFIG_MISSING')
    assert.equal(skipCode(() => target, () => { throw Error('EACCES') }), 'CONFIG_UNCHECKED')
    assert.equal(skipCode(() => { throw Error('CONFIG_UNSAFE') }, read), 'CONFIG_UNCHECKED')
    assert.deepEqual(verdict('qwen-code', ['conflict', 'missing'], false), ['fail', 'CONFIG_CONFLICT'])
    assert.deepEqual(verdict('opencode', ['conflict', 'missing'], false), ['skip', 'CONFIG_MISSING'])
    assert.deepEqual(verdict('pi', ['missing', 'unchanged'], false), ['pass', 'OK'])
    assert.deepEqual(verdict('pi', ['missing'], true), ['fail', 'CONFIG_MISSING'])
    assert.equal(variants('pi', { wire: 'chat' }, Buffer.from('contextWindow = 5')).length, 1)
  })

  test('Oh My Pi ignores a migrated models.json but still protects one awaiting migration', () => home(async deps => {
    const write = () => run(['init', 'omp', '--write'], deps)
    const file = put('oh-my-pi', deps, '{"providers":{}}', 'models.json')
    assert.equal((await write()).error, 'CONFIG_CONFLICT')
    assert.deepEqual((await local('oh-my-pi', deps)).code, 'CONFIG_MISSING')
    writeFileSync(file, 'providers:\n  other:\n    apiKey: KEY\n')
    assert.equal((await write()).write.status, 'updated')
    assert.equal((await local('oh-my-pi', deps)).state, 'pass')
    assert.equal(readFileSync(join(file, '..', 'models.json'), 'utf8'), '{"providers":{}}')
    writeFileSync(file.replace('.yml', '.yaml'), '')
    assert.equal(await named('omp', deps), 'CONFIG_CONFLICT')
    const target = { file: 'yml', competing: ['yaml'], legacy: ['json'] }
    assert.deepEqual(blockingFiles(target, () => true), ['yaml'])
    assert.deepEqual(blockingFiles(target, () => false), ['yaml', 'json'])
  }))

  test('client names and aliases ignore letter case in init and doctor', () => home(async deps => {
    for (const [name, id] of [['Hermes', 'hermes'], ['PI', 'pi'], ['OpenCode', 'opencode'], ['Kilo', 'kilo-code'], ['赫尔墨斯', 'hermes']]) {
      assert.equal((await run(['init', name], deps)).clientId, id)
      assert.equal(await named(name, deps), 'CONFIG_MISSING')
    }
    for (const name of ['Hermes ', 'her_mes', '../PI', '\u212Ailo', 'x'.repeat(65)]) {
      assert.equal((await run(['init', name], deps)).error, 'harness')
    }
  }))

  test('unsupported syntax is described as a limit of automatic setup in both languages', () => home(async deps => {
    const file = put('hermes', deps, unsupported.hermes[0])
    for (const [lang, text] of [['en', /may be valid[\s\S]*copy the entry manually/], ['zh', /文件可能没有问题[\s\S]*手动复制/]]) {
      const result = await run(['init', 'hermes', '--write', '--lang', lang], deps)
      assert.equal(result.error, 'CONFIG_INVALID')
      assert.match(result.text, text)
      assert.equal(cjk.test(result.text), lang === 'zh')
    }
    assert.equal(readFileSync(file, 'utf8'), unsupported.hermes[0])
    assert.deepEqual(readdirSync(join(file, '..')), ['config.yaml'])
  }))

  test('the Kimi launch command selects the OpenAI provider type in both shells', async () => {
    for (const [shell, line] of [['sh', "export KIMI_MODEL_PROVIDER_TYPE='openai'"], ['pwsh', "$env:KIMI_MODEL_PROVIDER_TYPE = 'openai'"]]) {
      const { launch } = await run(['init', 'Kimi', '--shell', shell])
      assert.ok(launch.includes(line))
      assert.ok(launch.indexOf(line) < launch.lastIndexOf('kimi'))
    }
  })

  test('OpenCode v2 previews and writes explain the v1 option, v1 does not repeat it', () => home(async deps => {
    for (const lang of ['en', 'zh']) {
      const { text } = await run(['init', 'opencode', '--write', '--dry-run', '--lang', lang], deps)
      assert.match(text, /--opencode-version 1/)
      assert.equal(cjk.test(text), lang === 'zh')
    }
    assert.doesNotMatch((await run(['init', 'opencode', '--write', '--opencode-version=1'], deps)).text, /--opencode-version/)
  }))

  test('Continue reaches the gateway on both wires after a real write', () => home(async deps => {
    for (const [wire, path] of [['chat', 'chat/completions'], ['messages', 'messages']]) {
      const { patch } = renderHarnessPlan('continue', { port: 18432, model: 'flash', wire })
      assert.equal(new URL(path, patch.value.apiBase + '/').href, 'http://127.0.0.1:18432/v1/' + path)
    }
    assert.equal((await run(['init', 'continue', '--wire=messages', '--write'], deps)).write.status, 'created')
    assert.match(readFileSync(configTarget('continue', deps).file, 'utf8'), /apiBase: "http:\/\/127\.0\.0\.1:18432\/v1"/)
    assert.equal((await run(['doctor', 'continue', '--wire=messages', '--offline'], deps)).ok, true)
    assert.equal((await local('continue', deps)).state, 'pass')
  }))

  test('retired clients state their shutdown date and stay read-only', async () => {
    for (const [id, en, zh] of [['iflow', /shut down on April 17, 2026/, /2026 年 4 月 17 日停止服务/],
      ['roo-code', /shut down on May 15, 2026/, /2026 年 5 月 15 日停止服务/]]) {
      assert.match(getHarness(id).note, en)
      assert.match(getHarness(id, 'zh').note, zh)
      assert.equal((await run(['init', id, '--write'])).error, 'WRITE_UNSUPPORTED')
    }
  })
}
