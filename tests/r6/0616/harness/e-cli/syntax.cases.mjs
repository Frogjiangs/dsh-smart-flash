import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { configTarget } from '../../../../../scripts/cli/config-targets.mjs'
import { home, run, secret } from './fixtures.mjs'

const bad = {
  opencode: ['{', '', '{//comment\n}', '{"same":1,"\\u0073ame":2}', '{"providers":{"x":{}, "x":{}}}',
    '{"__proto__":{}}', '{"providers":{"constructor":1}}', '{"k":[{"x":true,"x":false}]}', '{"name":"x",}'],
  pi: ['{"providers":', '{"providers":{}, "providers":{}}', '{"providers":{"prototype":1}}'],
  'codex-cli': ['[broken', '[a]\nx=1\nx=2', '[other]\n[other]', '[other]\nvalue="oops',
    '[a]\n[\\u0061]', 'bad..key=123', 'bad = [x]', 'bad = [1', 'bad = {x = 1', 'a = {x = 1}\n[a.y]', 'bad = """open', 'a = 1\n[a]', 'a = "ok"junk', 'name="a"\nname="b"'],
  continue: ['models: []', 'models: [{name: other}]', 'one: &ref x\ntwo: *ref', 'one: !unsafe something',
    '---\nname: x\n---\nname: y', 'models:\n  - name: x\n    name: y', '<<: *item', 'one: |\n  text',
    'models:\n  - name: a\n   apiKey: oops', 'role: "unterminated', 'models:\n  - *ref', 'models:\n  - !unsafe x'],
  hermes: ['providers: &p\n  test: x', 'providers: *ref', 'providers: {other: {}}',
    'cli: [one, *ref]', 'cli: [one, {other: x}]', 'cli: [one,,two]', 'cli: [one',
    'providers: {}\nproviders: {}', 'providers: {}\n  local: {}',
    'providers:\n  other:\n    <<: *creds', 'model:\n  default: a\n  default: b', 'constructor: x'],
}
const conflicts = {
  opencode: ['{"provider":{}}', '{"providers":"bad"}', '{"providers":{"smart_flash":{"extra":true}}}'],
  pi: ['{"providers":null}', '{"providers":{"smart-flash":{}}}'],
  'codex-cli': ['model_providers.smart_flash.env_key = "KEY"', '[model_providers."smart_flash"]',
    '[model_providers.smart_flash.other]', 'model_providers = {smart_flash={}}', '[model_providers]\nsmart_flash = {}'],
  continue: ['models: no', 'models:\n  name: other', 'models:\n  - name: dupe\n  - name: dupe'],
  hermes: ['providers: text', 'providers: null', 'providers:\n  smart_flash:\n    api_key: stored'],
}

export function registerSyntax(test) {
  for (const [id, invalid] of Object.entries(bad)) {
    test(id + ' rejects ambiguous documents, duplicates, malformed UTF-8 and invalid ownership without mutation', () => home(async deps => {
      const { directory, file } = configTarget(id, deps)
      mkdirSync(directory, { recursive: true })
      for (const [error, cases] of [
        ['CONFIG_INVALID', [...invalid, Buffer.from([0xc3, 0x28]), Buffer.alloc(1024 * 1024 + 1, 'a')]],
        ['CONFIG_CONFLICT', conflicts[id]],
      ]) {
        for (const value of cases) {
          const original = Buffer.from(value)
          writeFileSync(file, original)
          const result = await run(['init', id, '--write', '--json'], deps)
          assert.equal(result.error, error, id + ' case ' + cases.indexOf(value))
          assert.deepEqual(readFileSync(file), original)
          assert.deepEqual(readdirSync(directory), [basename(file)])
        }
      }
    }))
  }

  test('Hermes installer defaults survive init, repeat and offline doctor', () => home(async deps => {
    const { directory, file } = configTarget('hermes', deps)
    mkdirSync(directory, { recursive: true })
    const original = 'terminal:\n  client_env_passthrough: []  # keep\nmax_concurrent_sessions: null\n' +
      'agent:\n  personalities: {}\ngateway:\n# providers:\nplatform_toolsets:\n  cli: [hermes-cli]\n'
    writeFileSync(file, original)
    const args = ['init', 'hermes', '--write']
    assert.equal((await run(args, deps)).write.status, 'updated')
    const updated = readFileSync(file, 'utf8')
    assert.ok(updated.startsWith(original + 'providers:\n  smart_flash:\n'))
    assert.equal((await run(args, deps)).write.status, 'unchanged')
    assert.ok((await run(['doctor', 'hermes', '--offline'], deps)).ok)
    assert.equal(readFileSync(file, 'utf8'), updated)
  }))

  test('an empty Hermes provider map keeps its inline comment and the next section', () => home(async deps => {
    const { directory, file } = configTarget('hermes', deps)
    mkdirSync(directory, { recursive: true })
    const header = '\uFEFFproviders: {}  # keep {}\r\n'
    const tail = '# next section\r\nplatform_toolsets:\r\n  cli: [hermes-cli, web]'
    const original = header + tail
    writeFileSync(file, original)
    const args = ['init', 'hermes', '--write']
    assert.equal((await run(args, deps)).write.status, 'updated')
    const updated = readFileSync(file, 'utf8')
    assert.ok(updated.startsWith(header.replace('{}', '') + '  smart_flash:\r\n'))
    assert.ok(updated.endsWith(tail))
    assert.equal(readFileSync(file + '.bak', 'utf8'), original)
    assert.equal((await run(args, deps)).write.status, 'unchanged')
  }))

  test('a mismatched patch intent cannot supply defaults, destinations, raw keys or extra fields', () => home(async deps => {
    const valid = {
      targetId: 'hermes', operation: 'insert-provider', format: 'yaml', ownedPath: 'providers.smart_flash',
      value: { base_url: 'http://127.0.0.1:18432/v1', key_env: 'SMART_FLASH_TOKEN', transport: 'chat_completions', models: { m: {} } },
    }
    for (const change of [
      { ownedPath: 'model' }, { targetId: 'other' }, { operation: 'overwrite' },
      { value: { ...valid.value, key_env: secret } }, { value: { ...valid.value, api_key: secret } },
    ]) {
      const renderHarnessPlan = () => ({ guide: { snippet: secret }, patch: { ...valid, ...change } })
      const report = await run(['init', 'hermes', '--model=m', '--write'], { ...deps, renderHarnessPlan })
      assert.equal(report.error, 'CONFIG_INVALID')
    }
    assert.deepEqual(readdirSync(deps.homedir), [])
  }))

  test('an indentless model sequence keeps the neighboring section and secret reference intact', () => home(async deps => {
    const { directory, file } = configTarget('continue', deps)
    mkdirSync(directory)
    writeFileSync(file, 'models:\n- name: first\n  apiKey: "key#1"\nnotes: keep\n')
    const result = await run(['init', 'continue', '--write', '--token-env=LOCAL_NAME'], deps)
    assert.ok(result.ok)
    assert.match(readFileSync(file, 'utf8'), /- name: Smart Flash[\s\S]*\$\{\{ secrets\.LOCAL_NAME \}\}[\s\S]*\nnotes: keep\n$/)
  }))

  test('exclusive publication never replaces a file created during staging', () => home(async deps => {
    const { directory, file } = configTarget('pi', deps)
    deps.beforePublish = () => writeFileSync(file, secret)
    const result = await run(['init', 'pi', '--write'], deps)
    assert.equal(result.error, 'CONFIG_CHANGED')
    assert.equal(readFileSync(file, 'utf8'), secret)
    assert.deepEqual(readdirSync(directory), ['models.json'])
  }))
}
