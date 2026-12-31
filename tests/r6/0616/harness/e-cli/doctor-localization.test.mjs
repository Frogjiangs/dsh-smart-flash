import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../../../', import.meta.url))
const cli = join(root, 'scripts', 'smart-flash-cli.mjs')
const home = join(tmpdir(), 'smart-flash-doctor-localization-fixture')
const token = 'SyntheticDoctorToken'.padEnd(43, '_')

function doctor(lang, hasToken, json) {
  const env = {
    ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
    HOME: home, USERPROFILE: home, DSH_HOME: join(home, 'host'),
    APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'), XDG_CONFIG_HOME: join(home, 'config'),
    TEMP: home, TMP: home, TMPDIR: home, PATH: '',
    ...(hasToken && { SMART_FLASH_TOKEN: token }),
  }
  // Warp has a manual doctor check, so this exercises pass, failure and skip without reading client config.
  const child = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=' + root, '--allow-fs-read=' + join(root, '*'), cli,
    'doctor', 'warp', '--offline', '--lang', lang, ...(json ? ['--json'] : []),
  ], { env, windowsHide: true, encoding: 'utf8', timeout: 5000 })
  assert.ifError(child.error)
  assert.equal(child.signal, null)
  assert.ok(!(child.stdout + child.stderr).includes(token))
  return child
}

for (const [lang, hasToken, statusLine, networkLine] of [
  ['zh', true, 'token · 通过 · OK', 'network · 跳过 · OFFLINE'],
  ['zh', false, 'token · 失败 · TOKEN_MISSING · 请为本次会话设置指定的令牌变量。', 'network · 跳过 · OFFLINE'],
  ['en', true, 'token · pass · OK', 'network · skip · OFFLINE'],
  ['en', false, 'token · fail · TOKEN_MISSING · Set the selected token variable for this session.', 'network · skip · OFFLINE'],
]) {
  test('doctor text and JSON in ' + lang + ' with ' + (hasToken ? 'a valid token' : 'no token'), () => {
    const human = doctor(lang, hasToken, false)
    const machine = doctor(lang, hasToken, true)
    const exit = hasToken ? 0 : 1
    assert.equal(human.status, exit)
    assert.equal(machine.status, exit)
    assert.equal(hasToken ? human.stderr : human.stdout, '')
    assert.equal(machine.stderr, '')

    const reply = JSON.parse(machine.stdout)
    assert.deepEqual(Object.keys(reply).sort(), hasToken
      ? ['checks', 'command', 'lang', 'ok', 'text'] : ['checks', 'command', 'error', 'lang', 'ok', 'text'])
    assert.deepEqual([reply.command, reply.lang, reply.ok, reply.error],
      ['doctor', lang, hasToken, hasToken ? undefined : 'TOKEN_MISSING'])
    assert.deepEqual(reply.checks.map(({ id, state, code }) => [id, state, code]), [
      ['token', hasToken ? 'pass' : 'fail', hasToken ? 'OK' : 'TOKEN_MISSING'],
      ['network', 'skip', 'OFFLINE'],
      ['warp', 'skip', 'manual_check'],
    ])
    assert.ok(reply.checks[2].action.includes(lang === 'zh' ? '核对本机接入设置' : 'Check local settings'))
    const heading = lang === 'zh' ? '本机接入检查' : 'Local setup checks'
    const manualLine = ['warp', lang === 'zh' ? '跳过' : 'skip', 'manual_check', reply.checks[2].action].join(' · ')
    assert.deepEqual(reply.text.split('\n'), [heading, statusLine, networkLine, manualLine])
    assert.equal((hasToken ? human.stdout : human.stderr).trimEnd(), reply.text)
  })
}
