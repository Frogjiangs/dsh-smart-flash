import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { removable, runRemove } from '../../../scripts/cli/remove-25-bridge.mjs'
import { runCli } from '../../../scripts/smart-flash-cli.mjs'
import { configTarget } from '../../../scripts/cli/config-targets.mjs'
import { planWrite30Patch, write30Target } from '../../../scripts/cli/write30-targets.mjs'
import { planWrite25Remove } from '../../../scripts/cli/write25-remove.mjs'
import { formats } from '../../../scripts/cli/usage.mjs'

const read = file => readFileSync(file, 'utf8')
const put = (file, data) => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, data, { mode: 0o600 })
}

export function registerWrite25Hardening(test) {
  function isolated(name, run) {
    test(name, async () => {
      const temp = mkdtempSync(join(tmpdir(), 'sf-remove-'))
      const home = join(temp, 'home')
      try {
        mkdirSync(home, { mode: 0o700 })
        const deps = { homedir: home, env: { HOME: home, USERPROFILE: home } }
        const remove = (...args) => runCli(['remove', ...args], deps)
        await run({ temp, home, deps, remove })
      } finally { rmSync(temp, { recursive: true, force: true, maxRetries: 3 }) }
    })
  }
  const invalid = [
    ...['[]', '["existing"]'].map(v => ['zeroclaw', 'schema_version = 4\n[mcp]\nservers = ' + v + '\n[[mcp.servers]]\nname = "bridge"']),
    ['openclaw', '{"agents":{"$include":"x"}}'], ['openclaw', '{"models":{"providers":{"foo":{"$include":"x"}}}}'],
    ['openclaw', '{"a":[[{"\\u0024include":false}]]}'],
  ]
  for (const [id, src] of invalid) test(id + ' refuses ' + (src.split('\n')[2] ?? src), () => {
    const bytes = Buffer.from(src)
    const code = id === 'zeroclaw' ? 'CONFIG_INVALID' : 'CONFIG_CONFLICT'
    assert.throws(() => planWrite30Patch(bytes, id), { code })
    assert.throws(() => planWrite25Remove(bytes, id), { code })
    assert.equal(bytes.toString(), src)
  })
  isolated('CLI routes all 35 writable IDs and rejects unsupported clients', async ({ remove }) => {
    assert.equal(removable.length, 35)
    assert.deepEqual(removable.toSorted(), Object.keys(formats).sort())
    for (const id of removable) assert.equal((await remove(id)).write?.status, 'absent', id)
    assert.equal((await remove('warp')).error, 'WRITE_UNSUPPORTED')
    assert.equal((await remove('pi', '--model', 'other')).error, 'args')
  })
  const fixtures = {
    pi: '{"providers":{"smart-flash":{"baseUrl":"http://127.0.0.1:18432"}},"keep":true}',
    'codex-cli': '[mcp_servers.bridge]\ncommand = "node"\n[model_providers.smart_flash]\nbase_url = "http://localhost:18432"\n',
    goose: '{"name":"smart_flash","base_url":"http://localhost:18432"}',
  }
  for (const id of [...Object.keys(fixtures), 'zed', 'openclaw', 'nanobot', 'zeroclaw', 'aider']) isolated(id + ' remove', async ({ deps, remove }) => {
    const legacy = Object.hasOwn(fixtures, id), { file } = (legacy ? configTarget : write30Target)(id, deps)
    const opts = { model: 'local-1', wire: id === 'zed' ? 'messages' : 'chat', port: 19876, contextWindow: 8192, maxOutputTokens: 512, tokenEnv: 'FLASH_TEST' }
    const flags = legacy ? [] : ['--model', opts.model, '--wire', opts.wire, '--port', '19876', '--token-env', opts.tokenEnv,
      '--context-window', '8192', '--max-output-tokens', '512']
    const extra = { zed: '{"context_servers":{"bridge":{"$include":"keep"}}}', nanobot: '{"tools":{"mcpServers":{"bridge":{"$include":"keep"}}}}',
      openclaw: '{"mcp":{"servers":{"bridge":{"args":["$include"]}}}}', zeroclaw: 'schema_version = 4\n[mcp]\n[[mcp.servers]]\nname = "bridge"\n' }
    const bytes = legacy ? Buffer.from(fixtures[id]) : planWrite30Patch(extra[id], id, opts).bytes
    const changed = bytes.toString().replace(/127\.0\.0\.1|localhost/, 'other.invalid')
    put(file, changed)
    assert.equal((await remove(id, ...flags)).error, 'CONFIG_CONFLICT')
    assert.equal(read(file), changed)
    put(file, bytes)
    const preview = await remove(id, ...flags, '--dry-run')
    assert.equal(preview.write?.status, 'dry-run', preview.text)
    assert.match(preview.text, /Would (?:remove|delete)/)
    assert.deepEqual(readFileSync(file), bytes)
    assert.ok(!existsSync(file + '.remove.bak'))
    const result = await remove(id, ...flags, '--lang', 'zh')
    assert.equal(result.write?.status, id === 'goose' ? 'deleted' : 'removed', result.text)
    assert.match(result.text, /请妥善保管备份 .*\.remove\.bak/)
    assert.deepEqual(readFileSync(file + '.remove.bak'), bytes)
    if (!legacy) assert.deepEqual(readFileSync(file), planWrite25Remove(bytes, id, opts).nextBytes)
    if (extra[id] || id === 'codex-cli') assert.match(read(file), /bridge/)
    if (id === 'goose') assert.ok(!existsSync(file))
    if (id === 'pi') assert.deepEqual(JSON.parse(read(file)), { keep: true })
    assert.equal((await remove(id, ...flags)).write.status, 'absent')
    put(file, bytes)
    assert.equal((await remove(id, ...flags)).error, 'BACKUP_EXISTS')
    assert.deepEqual(readFileSync(file), bytes)
    assert.deepEqual(readFileSync(file + '.remove.bak'), bytes)
    rmSync(file + '.remove.bak')
  })
  isolated('Nanobot reports only present paths, and a concurrent edit wins', async ({ home, deps, remove }) => {
    const client = 'nanobot', { file } = write30Target(client, deps)
    const { providers } = JSON.parse(planWrite30Patch(undefined, client).bytes)
    const partial = JSON.stringify({ providers }), edited = '{"keep":"user-edit"}'
    put(file, partial)
    assert.deepEqual((await remove(client, '--dry-run')).write.paths, ['providers.smart_flash'])
    const result = await runRemove({ client, home, env: deps.env, beforePublish: () => put(file, edited) })
    assert.deepEqual([result.error, result.write.published, read(file)], ['CONFIG_CHANGED', false, edited])
    assert.equal(read(file + '.remove.bak'), partial)
    assert.ok(!existsSync(file + '.lock'))
  })
  isolated('a late Zed override blocks publication', async ({ home, deps }) => {
    const client = 'zed', { file, guards } = write30Target(client, deps)
    const bytes = planWrite30Patch(undefined, client).bytes
    put(file, bytes)
    const result = await runRemove({ client, home, env: deps.env, beforePublish: () => put(guards[0], bytes) })
    assert.deepEqual([result.error, result.write.published], ['CONFIG_CONFLICT', false])
    assert.deepEqual(readFileSync(file), bytes)
  })
  isolated('containment and conflicts stop removal before publishing', async ({ temp, home, deps, remove }) => {
    for (const client of ['zed', 'codex-cli']) {
      const env = { APPDATA: temp, XDG_CONFIG_HOME: temp, CODEX_HOME: temp }
      const platform = process.platform === 'win32' ? 'win32' : 'linux'
      assert.equal((await runRemove({ client, home, env, platform })).error, 'CONFIG_UNSAFE')
    }
    for (const [client, src] of invalid) {
      const { file } = write30Target(client, deps)
      put(file, src)
      assert.equal((await remove(client)).error, client === 'openclaw' ? 'CONFIG_CONFLICT' : 'CONFIG_INVALID')
      assert.equal(read(file), src)
    }
  })
}
