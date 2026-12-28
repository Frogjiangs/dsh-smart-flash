import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { expect, it } from 'vitest'
import { launcher } from '../../../../subscription/gateway-launch.ts'
import { getHarness } from '../../../../subscription/harness/templates/index.mjs'
import { model, ownerFixture } from './fixture.ts'

const codex = { kind: 'gatewayPreview', model, harnessId: 'codex-cli', wire: 'openai-responses' } as const
function launch(windows: boolean, path: string, dir = '/safe', id = 'claude-code') {
  return launcher(dir, { homedir: resolve('/safe'), env: { PATH: path } }, windows, getHarness(id)!, {
    model, lang: 'en', port: 18432, tokenEnvVar: 'SMART_FLASH_TEST_TOKEN',
    wire: id === 'codex-cli' ? 'responses' : 'messages',
  })
}

it('excludes default working-directory lookup in the Windows script', () => {
  const body = launch(true, 'C:\\Programs').extra!.body
  expect(body).toContain('set "NoDefaultCurrentDirectoryInExePath=1"')
  expect(body.indexOf('NoDefaultCurrentDirectoryInExePath')).toBeLessThan(body.indexOf('if not defined'))
  expect(body).toContain('call claude %%_sfArgs%%')
})

it.skipIf(sep === '\\')('uses only absolute PATH components inside the POSIX script, without splitting spaces', () => {
  const body = launch(false, '/bin').extra!.body
  const preamble = body.slice(0, body.indexOf('exec claude'))
  const result = execFileSync('/bin/sh', ['-c', preamble + 'printf %s "$PATH"'], {
    env: { PATH: '.::/opt/My Tool:./bin:/bin::.', SMART_FLASH_TEST_TOKEN: 'fixture' }, encoding: 'utf8',
  })
  expect(result).toBe('/opt/My Tool:/bin')
})

it.each([true, false])('guards the short command when PATH includes relative entries (Windows %s)', windows => {
  const unsafe = windows ? '.;;C:\\Programs' : '.::/bin'
  const line = launch(windows, unsafe, '/safe', 'codex-cli').launch
  expect(line).toContain('codex -p smart-flash')
  expect(line).toMatch(/PATH/i)
  expect(line).not.toContain(unsafe)
})

it('always quotes the Windows path and doubles PowerShell single quotation marks', () => {
  const dir = '/path,{A}’and‘x'
  expect(launch(true, 'C:\\Programs', dir).launch.replaceAll('\\', '/')).toBe("& '/path,{A}’’and‘‘x/sf-claude.cmd'")
})

it('reconnects without moving backups, prunes only old panel copies and leaves CLI backups alone', async () => {
  const f = await ownerFixture()
  try {
    const dir = join(f.root, '.codex'), path = join(dir, 'config.toml')
    mkdirSync(dir)
    writeFileSync(path + '.bak', 'CLI backup')
    writeFileSync(path + '.remove.bak', 'CLI removal')
    writeFileSync(path + '.smart-flash-manual.bak', 'mine')
    for (let i = 0; i < 4; i++) {
      const original = 'model = "mine-' + i + '"\n'
      writeFileSync(path, original)
      const preview = await f.command(codex)
      expect(preview).toMatchObject({ ok: true, action: 'updated' })
      const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: preview.ticket })
      expect((await f.command({ kind: 'gatewayDisconnect', clientId })).ok).toBe(true)
      expect(readFileSync(path, 'utf8')).toBe(original)
    }
    const copies = readdirSync(dir).filter(name => name.endsWith('.bak')).map(name => readFileSync(join(dir, name), 'utf8'))
    expect(copies).toHaveLength(6)
    expect(copies).toContain('CLI backup')
    expect(copies).toContain('CLI removal')
    expect(copies).toContain('mine')
    expect(copies).toContain('model = "mine-3"\n')
    expect(copies.some(text => text.includes('mine-0'))).toBe(false)
  } finally { await f.close() }
})
