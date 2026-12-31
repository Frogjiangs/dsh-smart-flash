import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runCli } from '../../../scripts/smart-flash-cli.mjs'
import { planWrite30Patch } from '../../../scripts/cli/write30-patch.mjs'
import { planWrite25Remove } from '../../../scripts/cli/write25-remove.mjs'

const cliEntry = fileURLToPath(new URL('../../../scripts/smart-flash-cli.mjs', import.meta.url))

function spawnCli(home, args) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: join(home, '.dsh') },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let out = '', err = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    child.on('close', code => {
      let json
      try { json = JSON.parse(out) } catch { /* ignore */ }
      resolve({ code, out, err, json })
    })
  })
}

test('12 concurrent caps set processes persist every entry with no leftover lock or tmp files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sf-caps-race-'))
  try {
    const ids = Array.from({ length: 12 }, (_, i) => 'tool' + i)
    const results = await Promise.all(ids.map(id => spawnCli(dir, ['caps', 'set', id, '--max-concurrent', '1', '--json'])))
    assert.deepEqual(results.map(r => [r.code, r.json?.ok]), ids.map(() => [0, true]))
    const gwDir = join(dir, '.dsh', 'state', 'smart-flash-subscriptions', 'gateway')
    const saved = JSON.parse(readFileSync(join(gwDir, 'client-caps.v1.json'), 'utf8'))
    assert.deepEqual(Object.keys(saved.clients).sort(), [...ids].sort())
    assert.deepEqual(readdirSync(gwDir), ['client-caps.v1.json'])
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('concurrent caps set racing on a stale lock loses zero writes across repeated rounds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sf-caps-stale-'))
  try {
    const gwDir = join(dir, '.dsh', 'state', 'smart-flash-subscriptions', 'gateway')
    mkdirSync(gwDir, { recursive: true })
    const lockFile = join(gwDir, 'client-caps.v1.json.lock')
    for (let round = 0; round < 5; round++) {
      const token = 'stale-' + round
      writeFileSync(lockFile, JSON.stringify({ pid: 99999999, token, at: Date.now() - 60_000 }) + '\n')
      const old = new Date(Date.now() - 60_000)
      utimesSync(lockFile, old, old)
      if (round % 2 === 1) {
        const id = createHash('sha256').update(lstatSync(lockFile).mtimeMs + '|' + token).digest('hex').slice(0, 16)
        const reapFile = lockFile + '.reap.' + id + '.1'
        writeFileSync(reapFile, '')
        utimesSync(reapFile, old, old)
      }
      const ids = Array.from({ length: 8 }, (_, i) => `r${round}t${i}`)
      const results = await Promise.all(ids.map(id => spawnCli(dir, ['caps', 'set', id, '--max-concurrent', '2', '--json'])))
      assert.deepEqual(results.map(r => [r.code, r.json?.ok]), ids.map(() => [0, true]), `round ${round}`)
      const saved = JSON.parse(readFileSync(join(gwDir, 'client-caps.v1.json'), 'utf8'))
      for (const id of ids) assert.equal(saved.clients[id]?.maxConcurrent, 2, `round ${round} missing ${id}`)
    }
    assert.deepEqual(readdirSync(gwDir), ['client-caps.v1.json'])
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('dead-PID lock is reclaimed promptly, held live lock fails fast with STORE_BUSY, and clear --all is atomic', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sf-caps-busy-'))
  try {
    const deps = { homedir: dir, env: { HOME: dir, USERPROFILE: dir } }
    const gwDir = join(dir, '.dsh', 'state', 'smart-flash-subscriptions', 'gateway')
    mkdirSync(gwDir, { recursive: true })
    const lockFile = join(gwDir, 'client-caps.v1.json.lock')

    // Spawn and exit a short-lived child so we have a guaranteed-dead PID.
    const deadPid = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true })
      const pid = child.pid
      child.on('error', reject)
      child.on('close', () => resolve(pid))
    })
    writeFileSync(lockFile, JSON.stringify({ pid: deadPid, token: 'dead', at: Date.now() }) + '\n')
    const t0 = Date.now()
    const reclaimed = await runCli(['caps', 'set', 'alpha', '--max-concurrent', '2', '--json'], deps)
    const deadElapsed = Date.now() - t0
    assert.equal(reclaimed.ok, true)
    assert.ok(deadElapsed < 4000, `expected fast dead-PID reclaim, took ${deadElapsed}ms`)

    // Active lock held by current live PID fails with STORE_BUSY in bounded time (~3s, not 94s).
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'live', at: Date.now() }) + '\n')
    const t1 = Date.now()
    const busy = await runCli(['caps', 'set', 'beta', '--max-concurrent', '2', '--json'], deps)
    const busyElapsed = Date.now() - t1
    assert.equal(busy.ok, false)
    assert.equal(busy.error, 'STORE_BUSY')
    assert.ok(busyElapsed >= 2500 && busyElapsed < 8000, `expected ~3s STORE_BUSY, took ${busyElapsed}ms`)
    rmSync(lockFile, { force: true })

    // Directory at lock path also terminates cleanly with STORE_BUSY instead of spinning forever.
    mkdirSync(lockFile)
    const t2 = Date.now()
    const dirBusy = await runCli(['caps', 'set', 'gamma', '--max-concurrent', '2', '--json'], deps)
    const dirElapsed = Date.now() - t2
    assert.equal(dirBusy.ok, false)
    assert.equal(dirBusy.error, 'STORE_BUSY')
    assert.ok(dirElapsed >= 2500 && dirElapsed < 8000, `expected ~3s STORE_BUSY on lock dir, took ${dirElapsed}ms`)
    rmSync(lockFile, { recursive: true, force: true })

    // clear --all removes all entries atomically and reports the exact list.
    assert.equal((await runCli(['caps', 'set', 'delta', '--max-concurrent', '3', '--json'], deps)).ok, true)
    const cleared = await runCli(['caps', 'clear', '--all', '--json'], deps)
    assert.equal(cleared.ok, true)
    assert.deepEqual(cleared.cleared, ['alpha', 'delta'])
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('provider API keys typed as caps client ID or init --model are refused while legacy saved IDs remain clearable and normal models pass', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sf-typed-keys-'))
  try {
    const deps = { homedir: dir, env: { HOME: dir, USERPROFILE: dir } }
    const keys = [
      ['tp', 'c8f2kqzw7mvn4xj9r5d1s6b3'].join('-'),
      ['ttp', 'c8f2kqzw7mvn4xj9r5d1s6b3'].join('-'),
      ['syn', 'fake00000000000000001'].join('_'),
      ['cmd', 'fake00000000000000001'].join('_'),
      ['oc', 'sk', 'fake000000000000001'].join('_'),
      ['cpk', 'fake0000000000000001'].join('_'),
      ['sk', 'sp', 'fakecn00000000000001'].join('-'),
    ]
    for (const key of keys) {
      const setRes = await runCli(['caps', 'set', key, '--max-concurrent', '1', '--json'], deps)
      assert.equal(setRes.ok, false, key)
      assert.equal(setRes.error, 'INVALID_CLIENT', key)
      assert.equal(JSON.stringify(setRes).includes(key), false, key)
      const clearRes = await runCli(['caps', 'clear', key, '--json'], deps)
      assert.equal(clearRes.ok, false, key)
      assert.equal(clearRes.error, 'INVALID_CLIENT', key)
      assert.equal(JSON.stringify(clearRes).includes(key), false, key)
      const modelRes = await runCli(['init', 'pi', '--write', '--model', key, '--json'], deps)
      assert.equal(modelRes.ok, false, key)
      assert.equal(modelRes.error, 'args', key)
      assert.equal(JSON.stringify(modelRes).includes(key), false, key)
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        const envRes = await runCli(['init', 'pi', '--token-env', key, '--json'], deps)
        assert.equal(envRes.ok, false, key)
        assert.equal(envRes.error, 'args', key)
        assert.equal(JSON.stringify(envRes).includes(key), false, key)
        const probeEnvRes = await runCli(['probe', 'go', '--key-env', key, '--json'], deps)
        assert.equal(probeEnvRes.ok, false, key)
        assert.equal(probeEnvRes.error, 'args', key)
        assert.equal(JSON.stringify(probeEnvRes).includes(key), false, key)
      }
    }
    assert.deepEqual(readdirSync(dir), [])

    // Previously saved legacy IDs matching the new filter can still be cleared individually.
    const gwDir = join(dir, '.dsh', 'state', 'smart-flash-subscriptions', 'gateway')
    mkdirSync(gwDir, { recursive: true })
    writeFileSync(join(gwDir, 'client-caps.v1.json'), JSON.stringify({
      schemaVersion: 1,
      clients: { cmd_runner_01: { maxConcurrent: 2 } },
    }) + '\n')
    const legacyClear = await runCli(['caps', 'clear', 'cmd_runner_01', '--json'], deps)
    assert.equal(legacyClear.ok, true)
    assert.deepEqual(legacyClear.cleared, ['cmd_runner_01'])

    // Ordinary names, normal uppercase env vars, and real model IDs with short prefixes continue to work.
    assert.equal((await runCli(['caps', 'set', 'tp-platform', '--max-concurrent', '2', '--json'], deps)).ok, true)
    for (const safeEnv of ['SMART_FLASH_TOKEN', 'SYN_API_KEY', 'CMD_TOKEN_1', 'HF_TOKEN']) {
      assert.equal((await runCli(['init', 'pi', '--token-env', safeEnv, '--json'], deps)).ok, true, safeEnv)
    }
    for (const safeModel of ['mimo-v2.6-flash', 'xai-grok-4-fast-reasoning', 'rk-3588-chat', 'hf-internal-testing']) {
      assert.equal((await runCli(['init', 'pi', '--model', safeModel, '--json'], deps)).ok, true, safeModel)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('zeroclaw disconnect removes the separator blank line before a later user section in LF and CRLF', () => {
  for (const nl of ['\n', '\r\n']) {
    const seed = ['schema_version = 4', '# 我的设置', 'user_setting = "keep"   # why', '', '[mine]', 'a = 1', ''].join(nl)
    const patched = planWrite30Patch(Buffer.from(seed), 'zeroclaw', { wire: 'chat' })
    assert.equal(patched.status, 'updated')
    const later = [nl, '[later]', 'b = 2', ''].join(nl)
    const withLater = patched.bytes.toString('utf8') + later
    const removed = planWrite25Remove(Buffer.from(withLater), 'zeroclaw', { wire: 'chat' })
    assert.equal(removed.status, 'removed')
    assert.equal(removed.nextBytes.toString('utf8'), seed + later)
  }
  // Existing comments inside or immediately next to the table stay intact.
  const fresh = planWrite30Patch(undefined, 'zeroclaw').bytes.toString('utf8')
  const withComments = fresh.replace('[providers.models.custom.smart_flash]', '[providers.models]\n[providers.models.custom.smart_flash] # keep\n# note')
  const removed = planWrite25Remove(Buffer.from(withComments), 'zeroclaw')
  assert.equal(removed.nextBytes.toString('utf8'), 'schema_version = 4\n\n[providers.models]\n# keep\n# note\n')
  assert.equal(existsSync(join(tmpdir(), 'nonexistent-sentinel')), false)
})
