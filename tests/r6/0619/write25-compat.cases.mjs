import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  MAX_BYTES, checkWrite30Directories, extractWrite30Sizes, planWrite30Patch, snapshotWrite30, parseYamlSeq,
  write30Target, Write30Error,
} from '../../../scripts/cli/write30-targets.mjs'
import { WRITE30_WIRES } from '../../../subscription/harness/templates/write30-recipes.mjs'
import { planWrite25Remove as remove } from '../../../scripts/cli/write25-remove.mjs'

function isolated(id, run) {
  const homedir = mkdtempSync(join(tmpdir(), '家 目录 café 🌏-'))
  try {
    const target = write30Target(id, { homedir, env: { HOME: '', USERPROFILE: homedir } })
    assert.ok(target.file.startsWith(homedir + (process.platform === 'win32' ? '\\' : '/')))
    assert.ok(checkWrite30Directories(target, true))
    run(target)
  } finally { rmSync(homedir, { recursive: true, force: true, maxRetries: 3 }) }
}

// The upstream API is a planner. Only commit successful changes in our scratch home.
function write(target, opts) {
  let bytes, plan
  try {
    bytes = snapshotWrite30(target).bytes
    plan = planWrite30Patch(bytes, target.id, opts)
  } catch (err) {
    if (!(err instanceof Write30Error)) throw err
    return { status: err.code }
  }
  if (plan.status === 'unchanged') assert.deepEqual(plan.bytes, bytes)
  else if (plan.status === 'created' || plan.status === 'updated') writeFileSync(target.file, plan.bytes, { mode: 0o600 })
  return plan
}

function options(wire, i) {
  let state = 0x06192500 + i
  const pick = n => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 8) % n
  const model = (wire !== 'gemini' && i % 3 ? 'team/' : '') + 'm+v.1:' + pick(100000)
  return { wire, model, tokenEnv: 'FLASH_' + pick(256), port: 1 + pick(65535),
    contextWindow: i % 8 ? 1 + pick(250000) : Number.MAX_SAFE_INTEGER,
    maxOutputTokens: i % 5 ? 1 + pick(200000) : undefined }
}

// Build both the edited file and an independent byte oracle without the new entries.
function edited(id, wire, fresh, i) {
  const bom = i & 1 ? '\uFEFF' : '', nl = i & 2 ? '\r\n' : '\n'
  const pack = s => Buffer.from(bom + (s + '\n'.repeat(i % 3)).replaceAll('\n', nl))
  const name = "用户's # " + i
  if (id === 'zeroclaw' || id === 'aider') {
    const toml = id === 'zeroclaw'
    const block = toml ? fresh.slice(fresh.indexOf('[')) : fresh
    const head = toml
      ? 'schema_version = 4\n[mcp]\nenabled = true\n[[mcp.servers]]\nname = "bridge"\nargs = ["--mcp", "中文"]\n'
      : "- name: openai/other\n  note: Bob's #1 friend's app\n  label: 'Sue''s #1' # keep\n"
    const tail = toml
      ? '[providers.models.custom.smart_flash_old]\nmodel = ' + JSON.stringify(name) + '\n[[mcp.servers]]\nname = "other"'
      : '- name: openai/other-' + i + '\n  note: ' + JSON.stringify(name)
    const render = owned => pack(head + '# 原样保留\n' + owned + '# user\n' + tail)
    return [render(block), render('')]
  }
  const bridge = { 'smart-flash': { command: 'node', args: ['bridge', name] } }
  const user = { name, text: '"smart_flash": { } , \\', n: JSON.rawJSON('9007199254740993') }
  const siblings = owned => {
    const entries = [['custom', user], ['smart_flash_old', user]]
    entries.splice(i % 3, 0, ...Object.entries(owned ?? {}))
    return Object.fromEntries(entries)
  }
  function config(data) {
    if (id === 'zed') {
      const key = wire === 'messages' ? 'anthropic_compatible' : 'openai_compatible'
      const other = wire === 'messages' ? 'openai_compatible' : 'anthropic_compatible'
      return { context_servers: bridge, language_models: {
        [key]: siblings(data.language_models?.[key]), [other]: { smart_flash: user } }, tab_size: 4 }
    }
    if (id === 'openclaw') return { mcp: { servers: bridge }, models: {
      mode: 'merge', providers: siblings(data.models?.providers) }, agents: { defaults: user } }
    return { tools: { mcpServers: bridge }, modelPresets: siblings(data.modelPresets),
      providers: siblings(data.providers), agents: { defaults: user } }
  }
  const indent = i % 3 && i % 5 === 0 ? 0 : ['\t', 2][i % 2]
  const render = data => pack(JSON.stringify(config(data), null, indent)
    .replaceAll('"smart_flash":', '"smart_\\u0066lash":'))
  return [render(JSON.parse(fresh)), render({})]
}

function roundTrip(t, wire, i) {
  const { file, id } = t, opts = options(wire, i)
  rmSync(file, { force: true })
  const fresh = write(t, opts)
  assert.equal(fresh.status, 'created')
  assert.equal(write(t, opts).status, 'unchanged')
  assert.deepEqual(readFileSync(file), fresh.bytes)
  const { model, contextWindow, maxOutputTokens } = opts
  const sizes = id === 'aider' ? {} : { contextWindow }
  if (maxOutputTokens) sizes.maxOutputTokens = Math.min(maxOutputTokens, Math.ceil(contextWindow / 2))
  assert.deepEqual(extractWrite30Sizes(id, wire, fresh.bytes, model), sizes)
  const [editedBytes, expected] = edited(id, wire, fresh.bytes.toString(), i)
  writeFileSync(file, editedBytes)
  assert.equal(write(t, opts).status, 'unchanged')
  assert.deepEqual(readFileSync(file), editedBytes)
  const result = remove(snapshotWrite30(t).bytes, id, opts)
  assert.deepEqual(result, { status: 'removed', changed: true, nextBytes: expected })
  writeFileSync(file, result.nextBytes)
  assert.deepEqual(remove(readFileSync(file), id, opts), { status: 'absent', changed: false, nextBytes: expected })
  const again = write(t, opts)
  assert.equal(again.status, 'updated')
  assert.equal(write(t, opts).status, 'unchanged')
  const output = readFileSync(file)
  assert.deepEqual(output, again.bytes)
  assert.equal(output.toString().startsWith('\uFEFF'), Boolean(i & 1))
  assert.doesNotMatch(output.toString(), i & 2 ? /(?<!\r)\n/ : /\r/)
  assert.deepEqual(extractWrite30Sizes(id, wire, output, model), sizes)
  const clean = remove(output, id, opts)
  assert.equal(clean.status, 'removed')
  const strip = buf => buf.toString().replace(/^\uFEFF/, '')
  if (id === 'zeroclaw' || id === 'aider') {
    const nl = i & 2 ? '\r\n' : '\n'
    const count = Math.max(i % 3, id === 'zeroclaw' ? 2 : 1)
    assert.equal(strip(clean.nextBytes), strip(expected).trimEnd() + nl.repeat(count))
  } else assert.deepEqual(JSON.parse(strip(clean.nextBytes)), JSON.parse(strip(expected)))
}

const malformed = {
  json: ['{"a":', '{"a":bad}', 'null', '[]', '42', '{"a":0,"a":1}', '{"__proto__":{}}', '{"x":1e999}'],
  zed: ['{/* unclosed', '{"a":1,,}', '{,}', '{"a":1} */'],
  openclaw: ['{// keep\n}', '{/* keep */"a":1}', '{"a":1,}'],
  nanobot: ['{// keep\n}', '{/* keep */"a":1}', '{"a":1,}'],
  zeroclaw: ['[broken', 'schema_version =', '[]', 'schema_version = 4\nschema_version = 4',
    ...['[1e999]', '1e999', '{ a = 1 }', '[\n 1,\n 2\n]', '"broken'].map(v => 'schema_version = 4\nv = ' + v)],
  aider: ['- name: "cut', '- name: [bad', 'name: a', '[]', 'false', '- name: x\n  name: y',
    '- name: x\n\tbad: 1', '- name: x\n  <<: 1', '- name: x\n  true: 1', '- name: x\n  field: a: b'],
}
const conflicts = {
  zed: ['{"language_models":[]}'],
  openclaw: ['{"$include":"file"}', '{"models":{"$include":"file"}}',
    '{"models":{"providers":{"$include":"file"}}}', '{"models":{"mode":"replace"}}', '{"models":false}'],
  nanobot: ['{"providers":[]}', '{"modelPresets":"bad"}'],
  zeroclaw: ['schema_version = 3', '[mcp]\nenabled = true', 'schema_version = 4\nproviders = []'],
  aider: ['- 3', '- name: false', '- model: x'],
}

function reject(t, wire, source, code) {
  const bytes = Buffer.from(source)
  writeFileSync(t.file, bytes, { mode: 0o600 })
  const result = write(t, { wire })
  assert.equal(result.status, code)
  assert.deepEqual(readFileSync(t.file), bytes)
  assert.throws(() => remove(bytes, t.id, { wire }), err => err instanceof Write30Error && err.code === code)
  assert.deepEqual(readFileSync(t.file), bytes)
}

export function registerWrite25Compatibility(test) {
  for (const [id, wires] of Object.entries(WRITE30_WIRES)) {
    test(id + ' empty HOME fallback', () => {
      for (const [platform, home] of [['win32', 'C:\\家 目录'], ['linux', '/tmp/家 目录'], ['darwin', '/Users/家 目录']]) {
        const select = profile => write30Target(id, { platform, homedir: home, env: { HOME: '', USERPROFILE: profile } })
        assert.equal(select(home).file, write30Target(id, { platform, homedir: home, env: { HOME: home } }).file)
        if (id !== 'zed') assert.throws(() => select(home + '2'), { code: 'CONFIG_CONFLICT' })
      }
    })
    for (const wire of wires) {
      const label = id + ' ' + wire + ' '
      for (let i = 0; i < 128; i++) test(label + 'round trip ' + i, () => isolated(id, target => roundTrip(target, wire, i)))
      const json = ['zed', 'openclaw', 'nanobot'].includes(id)
      const generated = planWrite30Patch(undefined, id, { wire }).bytes
      const truncated = generated.subarray(0, generated.indexOf(34) + 2)
      const invalid = [truncated, Buffer.alloc(MAX_BYTES + 1, 32), Buffer.from([0xc3, 0x28]), '\0', 'a\rb', 'a\nb\r\n', '\uFEFF\uFEFF{}',
        ...(json ? malformed.json : []), ...malformed[id]]
      for (const [code, cases] of [['CONFIG_INVALID', invalid], ['CONFIG_CONFLICT', conflicts[id]]]) {
        cases.forEach((s, i) => test(label + code + ' ' + i, () => isolated(id, target => reject(target, wire, s, code))))
      }
      test(label + 'exact ownership', () => {
        const { bytes } = planWrite30Patch(undefined, id, { wire })
        const changed = Buffer.from(bytes.toString().replace('127.0.0.1', 'localhost'))
        assert.throws(() => remove(changed, id, { wire }), { code: 'CONFIG_CONFLICT' })
        assert.equal(remove(undefined, id, { wire }).status, 'absent')
        const clean = remove(bytes, id, { wire })
        assert.ok(clean.changed)
        assert.equal(remove(clean.nextBytes, id, { wire }).status, 'absent')
      })
    }
  }

  for (const model of ['true', 'FALSE', 'Null', '<<', '__proto__', 'prototype', 'constructor']) {
    test('aider reserved ' + model, () => assert.throws(() => planWrite30Patch(undefined, 'aider', { model }), { code: 'args' }))
  }
  test('nanobot partial installation', () => {
    const data = JSON.parse(planWrite30Patch(undefined, 'nanobot').bytes)
    for (const [key, value] of Object.entries(data)) {
      const result = remove(JSON.stringify({ [key]: value }), 'nanobot')
      assert.deepEqual(JSON.parse(result.nextBytes), { [key]: {} })
      assert.equal(remove(result.nextBytes, 'nanobot').status, 'absent')
    }
  })

  test('zed removal at the byte limit never simulates an oversized insertion', () => {
    const compact = JSON.stringify(JSON.parse(planWrite30Patch(undefined, 'zed').bytes))
    const result = remove(compact.padEnd(MAX_BYTES), 'zed')
    assert.equal(result.status, 'removed')
    assert.equal(remove(result.nextBytes, 'zed').status, 'absent')
  })
  test('zed removing one wire keeps the other', () => {
    const chat = planWrite30Patch(undefined, 'zed').bytes
    const both = planWrite30Patch(chat, 'zed', { wire: 'messages' }).bytes
    const result = remove(both, 'zed', { wire: 'messages' })
    assert.equal(planWrite30Patch(result.nextBytes, 'zed').status, 'unchanged')
    assert.equal(remove(result.nextBytes, 'zed', { wire: 'messages' }).status, 'absent')
  })
  test('zeroclaw quoted table, explicit ancestors and user comments', () => {
    const fresh = planWrite30Patch(undefined, 'zeroclaw').bytes.toString()
    const src = fresh.replace('[providers.models.custom.smart_flash]',
      '[providers.models]\n[providers . models.custom."smart_flash"] # user\n# note')
    assert.equal(remove(src, 'zeroclaw').nextBytes.toString(), 'schema_version = 4\n\n[providers.models]\n# user\n# note\n')
  })
  test('aider standalone dash, inline comment and same-name collision', () => {
    const fresh = planWrite30Patch(undefined, 'aider').bytes.toString()
    const src = fresh.replace('- name:', '- # saved\n  name:')
    assert.equal(remove(src, 'aider').nextBytes.toString(), '# saved\n')
    assert.throws(() => remove(fresh + fresh, 'aider'), { code: 'CONFIG_CONFLICT' })
  })

  test('aider quoted and unquoted hash with apostrophes', () => {
    const { root } = parseYamlSeq("- name: Bob's #1 friend's app\n  label: 'Sue''s #1' # keep\n")
    assert.deepEqual(root, [{ name: "Bob's", label: "Sue's #1" }])
  })
  test('openclaw key reference requires uppercase variables on every wire', () => {
    for (const wire of WRITE30_WIRES.openclaw) {
      assert.throws(() => planWrite30Patch(undefined, 'openclaw', { wire, tokenEnv: 'lower' }), { code: 'INVALID_TOKEN_ENV' })
    }
  })
}
