import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { gunzipSync, gzipSync } from 'node:zlib'
import { inspectTarball, normalizeTarball, readPackage } from '../../../scripts/tar-mode-fix.mjs'
import { verifyReleaseTgz } from '../../../scripts/verify-release-tgz.mjs'

const root = resolve(import.meta.dirname, '../../..')
const script = join(root, 'scripts/verify-release-tgz.mjs')
const cli = 'scripts/smart-flash-cli.mjs'
const shebang = '#!/usr/bin/env node\n'
const long = 'package/scripts/' + 'a'.repeat(90) + '-检查.mjs'
const targets = ['package/' + cli, 'package/bin/tool', long]
const manifest = { version: '0.6.19', bin: { smart: './' + cli, second: 'bin/tool' } }


function isolated(runTest) {
  const temp = mkdtempSync(join(tmpdir(), 'sf-pack-'))
  const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp }
  const options = { cwd: temp, encoding: 'utf8', windowsHide: true, env }
  try { runTest(temp, options) } finally { rmSync(temp, { recursive: true, force: true, maxRetries: 3 }) }
}

function run(options, path, action, expected = 0) {
  const result = spawnSync(process.execPath, [script, action, path, '--json'], options)
  assert.equal(result.status, expected, result.stdout + result.stderr)
  const data = JSON.parse(result.stdout)
  assert.equal(data.ok, !expected)
  return data
}

function entry(name, text, type = '0', prefix = '') {
  const head = Buffer.alloc(512), body = Buffer.from(text)
  head.write(name)
  head.write('0000644\0' + '0000000\0'.repeat(2), 100)
  head.write(body.length.toString(8).padStart(11, '0') + '\0' + '12345670123\0', 124)
  head.fill(32, 148, 156)
  head.write(type, 156)
  head.write('ustar\0' + '00', 257)
  head.write(prefix, 345)
  const sum = head.reduce((a, b) => a + b)
  head.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  return Buffer.concat([head, body, Buffer.alloc((-body.length) & 511)])
}

function pax(key, value) {
  const rest = ' ' + key + '=' + value + '\n'
  let size = Buffer.byteLength(rest) + 1
  while (Buffer.byteLength(size + rest) !== size) size = Buffer.byteLength(size + rest)
  return size + rest
}

export { fixture as packageFixture }
function fixture(changes = {}) {
  const files = {
    'package.json': JSON.stringify(manifest),
    'lib/index.js': 'export default 1\n',
    'lib/client.js': 'var RELEASE = { version: "0.6.19" }\n',
    [cli]: shebang + 'if(process.argv.slice(2).join(" ")==="init --list")console.log("Available clients\\ncli · opencode")',
    'scripts/passive.mjs': '// no shebang\n',
    'outside.mjs': shebang,
    ...changes,
  }
  return gzipSync(Buffer.concat([
    entry('PaxHeaders/global', pax('mtime', '12345.678'), 'g'),
    entry('PaxHeaders/path', pax('path', long) + pax('comment', 'π'), 'x'),
    entry('package/short', shebang + '// 长路径\n'),
    entry('tool', 'plain bin\n', '0', 'package/bin'),
    ...Object.entries(files).filter(([, v]) => v !== null).map(([k, v]) => entry('package/' + k, v)),
    Buffer.alloc(4096),
  ]))
}

function assertRepair(before, after, expected) {
  const { entries, checksumValid } = inspectTarball(after)
  assert.equal(checksumValid, true)
  const { tar, files, executables } = readPackage(after)
  assert.deepEqual(executables.toSorted(), expected.toSorted())
  const original = gunzipSync(before)
  for (const name of expected) {
    assert.equal(entries.find(e => e.name === name).mode, 0o755)
    const { header } = files.get(name)
    assert.equal(header.toString('ascii', 100, 108), '0000755\0')
    const start = header.byteOffset - tar.byteOffset
    for (const offset of [100, 148]) original.copy(header, offset, start + offset, start + offset + 8)
  }
  assert.ok(tar.equals(original), 'only selected mode and checksum fields may change')
  assert.ok(normalizeTarball(after).equals(after), 'deterministic and idempotent')
}

export function registerReleasePackTooling(test) {
  const packTest = (name, runTest) => test(name, () => isolated(runTest))

  packTest('0644 fails, repair preserves PAX, payloads, timestamps and padding, then CLI passes', (temp, options) => {
    const path = join(temp, 'test.tgz'), original = fixture()
    writeFileSync(path, original)
    const failure = run(options, path, '--verify', 1)
    assert.match(failure.error, /0755/)
    for (const name of targets) assert.ok(failure.error.includes(name))
    assert.equal(run(options, path, '--fix-0755').executables.length, 3)
    assertRepair(original, readFileSync(path), targets)
    assert.equal(run(options, path, '--verify').smoke, true)
    const listing = spawnSync('tar', ['-tzf', 'test.tgz'], options)
    if (listing.error?.code === 'ENOENT') return
    assert.equal(listing.status, 0, listing.stderr)
    assert.ok(listing.stdout.includes('package/' + cli))
    const details = execFileSync('tar', ['-tvzf', 'test.tgz'], options)
    assert.equal(details.match(/^-rwxr-xr-x/gm)?.length, 3, details)
  })

  packTest('the check passes when the temporary directory is behind a link, as on macOS', (temp, options) => {
    const path = join(temp, 'test.tgz'), link = join(temp, 'link')
    writeFileSync(path, normalizeTarball(fixture()))
    mkdirSync(join(temp, 'real'))
    symlinkSync(join(temp, 'real'), link, 'junction')
    const env = { ...options.env, TEMP: link, TMP: link, TMPDIR: link }
    assert.equal(run({ ...options, env }, path, '--verify').smoke, true)
    assert.deepEqual(readdirSync(link), [])
  })

  test('string bin works, missing targets and unsafe paths fail', () => {
    const bytes = fixture({ 'package.json': JSON.stringify({ ...manifest, bin: './bin/tool' }) })
    assertRepair(bytes, normalizeTarball(bytes), targets)
    assert.throws(() => normalizeTarball(fixture({ [cli]: null })), /Missing bin/)
    assert.throws(() => normalizeTarball(fixture({ '../escape': 'unsafe' })), /Unsafe/)
  })

  packTest('reject invalid gzip and bad PAX checksum without rewriting the input', (temp, options) => {
    const raw = gunzipSync(fixture())
    raw[136] ^= 1
    const bad = gzipSync(raw), path = join(temp, 'bad.tgz')
    assert.equal(inspectTarball(bad).checksumValid, false)
    assert.throws(() => verifyReleaseTgz(bad), /checksum/)
    writeFileSync(path, bad)
    assert.match(run(options, path, '--fix-0755', 1).error, /checksum/)
    assert.ok(readFileSync(path).equals(bad))
    assert.throws(() => verifyReleaseTgz(bad.subarray(0, -2)), /unexpected end/i)
  })

  for (const [label, changes, reason] of [
    ['CRLF license', { LICENSE: 'MIT\r\n' }, /CRLF in package\/LICENSE/],
    ['CRLF stylesheet', { 'theme.css': 'a {}\r\n' }, /CRLF/],
    ['MiMo key', { 'config.yml': 'key: tp-' + 'Qk7zX'.repeat(6) }, /Secret/],
    ['CRLF', { 'scripts/passive.mjs': '// bad\r\n' }, /CRLF/],
    ['secret', { 'README.md': 'sk-' + 'fakekey1234567890' }, /Secret/],
    ['credential', { 'settings.json': JSON.stringify({ password: 'example-12345' }) }, /Secret/],
    ['token', { 'notes.txt': 'token=example-12345' }, /Secret/],
    ['private path', { 'a.txt': 'C:\\Users\\someone\\project' }, /private path/],
    ['missing index', { 'lib/index.js': null }, /lib\/index/],
    ['version', { 'lib/client.js': "const RELEASE={version:'0.6.17'}" }, /RELEASE.version/],
    ['node import', { 'lib/client.js': 'export { readFile } from "node:fs"' }, /node: import/],
    ['browser field', { 'package.json': JSON.stringify({ ...manifest, browser: './web.js' }),
      'web.js': 'import("node:os")' }, /node: import/],
    ['nonzero exit', { [cli]: 'process.exit(2)' }, /failed: 2/],
    ['wrong output', { [cli]: 'console.log("help")' }, /Unexpected CLI/],
  ]) packTest('reject ' + label, temp => {
    assert.throws(() => verifyReleaseTgz(normalizeTarball(fixture(changes))), reason)
    assert.ok(!readdirSync(temp).some(n => n.startsWith('sf-cli-')))
  })

  packTest('live release offline npm pack, repair and extracted init --list', (temp, options) => {
    const source = root
    const copy = join(temp, 'pkg')
    mkdirSync(copy)
    for (const name of ['scripts', 'src', 'subscription', 'package.json', 'README.md', 'cordis.patch.yml', 'LICENSE'])
      cpSync(join(source, name), join(copy, name), { recursive: true })
    const win = process.platform === 'win32'
    const esbuild = createRequire(join(source, 'package.json')).resolve('esbuild')
    const exe = win ? 'esbuild.exe' : 'bin/esbuild'
    const native = createRequire(esbuild).resolve('@esbuild/' + process.platform + '-' + process.arch + '/' + exe)
    cpSync(dirname(dirname(esbuild)), join(copy, 'node_modules/esbuild'), { recursive: true })
    const binary = join(temp, win ? 'esbuild.exe' : 'esbuild')
    cpSync(native, binary)
    const env = { ...options.env, npm_config_cache: join(temp, 'cache'), npm_config_update_notifier: 'false',
      ESBUILD_BINARY_PATH: binary, HOME: temp, USERPROFILE: temp }
    const args = ['pack', '--offline', '--json', '--ignore-scripts=false']
    execFileSync(win ? process.env.ComSpec : 'npm', win ? ['/d', '/c', 'npm.cmd', ...args] : args,
      { ...options, cwd: copy, env })
    const path = join(copy, readdirSync(copy).find(n => n.endsWith('.tgz')))
    const before = readFileSync(path)
    const expected = [cli, 'scripts/check-subscription.mjs', 'scripts/log-summary.mjs'].map(n => 'package/' + n)
    const { files } = readPackage(before)
    const modes = expected.map(n => files.get(n).mode.toString(8))
    if (win) {
      assert.deepEqual(modes, ['644', '644', '644'])
      assert.match(run(options, path, '--verify', 1).error, /0755/)
    }
    run(options, path, '--fix-0755')
    assertRepair(before, readFileSync(path), expected)
    const summary = run(options, path, '--verify')
    assert.equal(summary.smoke, true)
    assert.equal(summary.version, JSON.parse(readFileSync(join(source, 'package.json'))).version)
  })
}
