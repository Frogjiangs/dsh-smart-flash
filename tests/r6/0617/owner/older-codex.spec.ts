/** 0.6.18 and 0.8.0 told Codex never to retry. Their entry is still ours: the check knows it, and writing again brings it up to date. */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { runCli } from '../../../../scripts/smart-flash-cli.mjs'
import { model, ownerFixture } from './fixture.ts'

const rows = 'request_max_retries = 0\nstream_max_retries = 0\n'
function setup(eol = '\n') {
  const home = mkdtempSync(join(tmpdir(), 'older-codex-')), dir = join(home, '.codex'), file = join(dir, 'config.toml')
  mkdirSync(dir)
  const cli = (...args: string[]): Promise<any> => runCli([...args, '--json'], { homedir: home, env: { SMART_FLASH_TOKEN: 'a'.repeat(43) } })
  const read = () => readFileSync(file, 'utf8')
  /** The current entry between the user's own settings, then the same as an older version left it. */
  async function older(edit = (text: string) => text) {
    writeFileSync(file, '# mine\nmodel = "x"\n\n'.replaceAll('\n', eol))
    expect(await cli('init', 'codex-cli', '--write')).toMatchObject({ write: { status: 'updated' } })
    rmSync(file + '.bak')
    const after = ('\n[mcp_servers.other]\ncommand = "y"\nrequest_max_retries = 0\n').replaceAll('\n', eol), now = read() + after
    const old = edit(now.replace('supports_websockets = false' + eol, m => m + rows.replaceAll('\n', eol)))
    expect(old).not.toBe(now)
    writeFileSync(file, old)
    return { now, old }
  }
  return { file, cli, read, older, end: () => rmSync(home, { recursive: true, force: true }) }
}
const doctor = async (cli: ReturnType<typeof setup>['cli']) => (await cli('doctor', 'codex-cli', '--offline')).checks.find((c: any) => c.id === 'codex-cli')

it.each(['\n', '\r\n'])('knows the entry of an older version and removes only its two extra lines (%j)', async eol => {
  const s = setup(eol)
  try {
    const { now, old } = await s.older()
    expect(await doctor(s.cli)).toMatchObject({ state: 'pass', code: 'CONFIG_OLD', action: expect.stringContaining('init codex-cli --write') })
    expect(await s.cli('init', 'codex-cli', '--write', '--dry-run')).toMatchObject({ ok: true, write: { status: 'dry-run', action: 'updated' } })
    expect(s.read()).toBe(old)
    expect(await s.cli('init', 'codex-cli', '--write')).toMatchObject({ ok: true, write: { status: 'updated' } })
    expect(s.read()).toBe(now)
    expect(readFileSync(s.file + '.bak', 'utf8')).toBe(old)
    expect(await doctor(s.cli)).toMatchObject({ state: 'pass', code: 'OK' })
    expect(await s.cli('init', 'codex-cli', '--write')).toMatchObject({ ok: true, write: { status: 'unchanged' } })
  } finally { s.end() }
})

it.each([
  ['another number', (t: string) => t.replace('request_max_retries = 0', 'request_max_retries = 4')],
  ['a note on the line', (t: string) => t.replace('stream_max_retries = 0', 'stream_max_retries = 0 # mine')],
  ['one line only', (t: string) => t.replace('stream_max_retries = 0\n', '')],
  ['one more setting', (t: string) => t.replace('stream_max_retries = 0\n', m => m + 'stream_idle_timeout_ms = 9\n')],
])('leaves an entry the user has edited alone: %s', async (_, edit) => {
  const s = setup()
  try {
    const { old } = await s.older(edit)
    expect(await doctor(s.cli)).toMatchObject({ state: 'fail', code: 'CONFIG_CONFLICT' })
    expect(await s.cli('init', 'codex-cli', '--write')).toMatchObject({ ok: false, error: 'CONFIG_CONFLICT' })
    expect(s.read()).toBe(old)
  } finally { s.end() }
})

it('a commented header in another provider does not make its retry settings ours', async () => {
  const s = setup()
  try {
    const { now, old } = await s.older()
    const sample = old.slice(old.indexOf('[model_providers.smart_flash]'), old.indexOf('\n[mcp_servers.other]'))
    const mine = now + '\n[model_providers.other]\n# ' + sample
    writeFileSync(s.file, mine)
    expect(await s.cli('init', 'codex-cli', '--write')).toMatchObject({ ok: true, write: { status: 'unchanged' } })
    expect(s.read()).toBe(mine)
  } finally { s.end() }
})

it('connects from the panel over an entry the older command wrote, and takes all of it out again', async () => {
  const f = await ownerFixture()
  try {
    const file = join(f.root, '.codex/config.toml'), mine = '# mine\nmodel = "x"\n'
    const cmd = { kind: 'gatewayPreview', model, harnessId: 'codex-cli', wire: 'openai-responses' } as const
    mkdirSync(join(f.root, '.codex'))
    writeFileSync(file, mine)
    const first = await f.command({ kind: 'gatewayConnect', ticket: (await f.command(cmd)).ticket })
    writeFileSync(file, readFileSync(file, 'utf8') + rows)
    // The receipt of the panel is not about this one: as if only the command had been used.
    await f.command({ kind: 'gatewayRevokeClient', clientId: first.clientId })
    const plan = await f.command(cmd)
    expect(plan).toMatchObject({ action: 'updated' })
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: plan.ticket })
    expect(readFileSync(file, 'utf8')).not.toContain('max_retries')
    expect(await f.command({ kind: 'gatewayDisconnect', clientId })).toMatchObject({ ok: true })
    expect(readFileSync(file, 'utf8')).toBe(mine)
  } finally { await f.close() }
})

const blank = '\n[shell_environment_policy.set]\nSMART_FLASH_CODEX_TOKEN = ""\n'
it.each([true, false])('keeps the token out of the commands Codex runs, and brings an earlier start profile up to date (digest %j)', async digest => {
  const f = await ownerFixture()
  try {
    const cmd = { kind: 'gatewayPreview', model, harnessId: 'codex-cli', wire: 'openai-responses' } as const
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: (await f.command(cmd)).ticket })
    const profile = join(f.root, '.codex/smart-flash.config.toml'), receipt = join(f.root, 'gateway/connection-' + clientId + '.json')
    // Codex saves the exported variables of the terminal in shell_snapshots. An override leaves this one out and touches nothing else there.
    const now = readFileSync(profile, 'utf8')
    const older = now.replace(blank, '').replace(/^(?:model_context_window = \d+|features\.view_image = (?:true|false)|agents\.default_subagent_model = "[^"]*")\n/gm, '')
    expect(now.endsWith(blank)).toBe(true)
    expect(now).toContain('model_context_window = ')
    writeFileSync(profile, older)
    const { extraDigest, mainDigest, createdDigest, ...rest } = JSON.parse(readFileSync(receipt, 'utf8'))
    writeFileSync(receipt, JSON.stringify(digest ? { ...rest, mainDigest, createdDigest, extraDigest: createHash('sha256').update(older).digest('hex') } : rest))
    f.deps.port = f.initial.port
    await f.command({ kind: 'setGatewayEnabled', enabled: false })
    const { clients } = await f.command({ kind: 'setGatewayEnabled', enabled: true })
    expect(clients[0].connection).toMatchObject({ changed: false, updateFailed: false })
    expect(readFileSync(profile, 'utf8')).toBe(now)
    expect(await f.command({ kind: 'gatewayDisconnect', clientId })).toMatchObject({ ok: true })
    expect(existsSync(profile)).toBe(false)
  } finally { await f.close() }
})

it.each(['sh', 'pwsh'] as const)('does the same in the start command for %s', async shell => {
  const { launch } = await setup().cli('init', 'codex-cli', '--shell', shell)
  expect(launch).toContain(' -c shell_environment_policy.set.SMART_FLASH_TOKEN=')
})
