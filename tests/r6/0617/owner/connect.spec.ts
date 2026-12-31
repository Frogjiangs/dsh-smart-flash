import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { GatewayStatus } from '../../../../subscription/gateway-contract.ts'
import { windowsUserEnv } from '../../../../subscription/gateway-user-env.ts'
import { model, ownerFixture, peer } from './fixture.ts'

const copies = (path: string) => readdirSync(dirname(path)).filter(name => name.startsWith(basename(path) + '.smart-flash-') && name.endsWith('.bak'))
  .map(name => readFileSync(join(dirname(path), name), 'utf8'))
const codex = { kind: 'gatewayPreview', model, harnessId: 'codex-cli', wire: 'openai-responses' } as const
const pi = { ...codex, harnessId: 'pi', wire: 'openai-chat' } as const
const confirm = (ticket: string) => ({ kind: 'gatewayConnect', ticket } as const)

it('previews the real target, writes only on confirmation and consumes a ticket once', async () => {
  const f = await ownerFixture()
  try {
    const plan = await f.command(codex)
    expect(plan).toMatchObject({ action: 'created', target: '~/.codex/config.toml', env: 'SMART_FLASH_CODEX_TOKEN' })
    expect(existsSync(join(f.root, '.codex'))).toBe(false)
    expect((await f.command({ kind: 'gatewayStatus' })).clients).toHaveLength(0)
    const result = await f.command(confirm(plan.ticket))
    expect(result.ok).toBe(true)
    expect(result.setup.startsWith(' export SMART_FLASH_CODEX_TOKEN=')).toBe(true)
    const config = readFileSync(join(f.root, '.codex/config.toml'), 'utf8')
    const profile = readFileSync(join(f.root, '.codex/smart-flash.config.toml'), 'utf8')
    expect(profile).toContain('model_provider = "smart_flash"')
    expect(profile).toContain('model = "' + model + '"')
    expect(profile).toContain('web_search = "disabled"')
    expect(profile).toContain('[model_providers.smart_flash]\nmodel_catalog_url = "http://127.0.0.1:' + f.initial.port + '/v1/models"\n')
    expect(profile).not.toMatch(/multi_agent|goals|request_user_input/)
    expect(config).toContain('env_key = "SMART_FLASH_CODEX_TOKEN"')
    expect(await f.command(confirm(plan.ticket))).toMatchObject({ ok: false })
    expect(await f.command({ kind: 'gatewayCheck', clientId: result.clientId })).toEqual({ ok: true })
    expect(f.sent).toHaveLength(0)
  } finally { await f.close() }
})

it('disconnecting VS Code leaves other local providers whose display name or id resembles ours', async () => {
  const f = await ownerFixture()
  try {
    const request = { ...pi, harnessId: 'copilot-byok' }
    const { target } = await f.command(request)
    const file = join(f.root, target.slice(2)), mine = JSON.stringify([
      { name: 'Local', vendor: 'customendpoint', displayName: 'Smart Flash', models: [{ url: 'http://localhost:9123/v1' }] },
    ])
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, mine)
    const { clientId } = await f.command(confirm((await f.command(request)).ticket))
    expect((await f.command({ kind: 'gatewayDisconnect', clientId })).ok).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe(mine)
  } finally { await f.close() }
})

it('rejects paths, unrelated principals, invalid scopes, and conflicts before issuing anything', async () => {
  const f = await ownerFixture()
  try {
    for (const cmd of [{ ...codex, path: 'elsewhere' }, { ...codex, harnessId: 'codex' },
      { ...codex, wire: 'openai-chat' }, { ...codex, model: 'unknown' }])
      await expect(f.owner.command(cmd, peer())).rejects.toThrow()
    await expect(f.owner.command(codex, { ...peer(), principal: { kind: 'guest' } })).rejects.toThrow('LOCAL_OWNER_REQUIRED')
    const path = join(f.root, '.codex/config.toml')
    mkdirSync(join(f.root, '.codex'))
    writeFileSync(path, 'model = "original"\n')
    const plan = await f.command(codex)
    expect(plan.action).toBe('updated')
    writeFileSync(path, '[model_providers.smart_flash]\nname = "other"\n')
    expect((await f.command(confirm(plan.ticket))).ok).toBe(false)
    expect(await f.command(codex)).toMatchObject({ ok: false, error: 'CONFIG_CONFLICT' })
    expect(existsSync(path + '.bak')).toBe(false)
    expect((await f.command({ kind: 'gatewayStatus' })).clients).toHaveLength(0)
  } finally { await f.close() }
})

function windows() {
  const values = new Map<string, string>(), calls: unknown[] = []
  const state = { failWrite: false, failDelete: false }
  const broadcasts: (() => void)[] = []
  const userEnv = windowsUserEnv((exe, args, opts) => {
    const name = opts.env.SF_NAME!, stdout = new PassThrough(), stdin = new PassThrough()
    const child = Object.assign(new EventEmitter(), { stdout, stdin, unref() {}, kill() { return true } })
    calls.push([exe, args, opts])
    let input = ''
    stdin.on('data', chunk => { input += chunk })
    stdin.on('end', () => {
      const [old, value] = input.split('\n')
      if (!input) { stdout.end(values.get(name) ?? ''); child.emit('close', 0); return }
      if (old !== (values.get(name) ?? '') || (value ? state.failWrite : state.failDelete)) {
        child.emit('close', 1)
        return
      }
      if (value) values.set(name, value)
      else values.delete(name)
      stdout.write('OK\r\n')
      broadcasts.push(() => { stdout.end(); child.emit('close', 1) })
    })
    return child
  }, 'C:\\Windows')
  return { connection: { windows: true, userEnv }, values, state, calls, broadcasts }
}

it('uses only stdin to set independent Windows user variables and rotates them without a browser token', async () => {
  const win = windows(), f = await ownerFixture(win)
  const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')]
  try {
    const plans = await Promise.all([f.command(codex), f.command(pi)])
    const [one, two] = await Promise.all(plans.map(p => f.command(confirm(p.ticket))))
    expect(one.ok && two.ok).toBe(true)
    expect(win.values.size).toBe(2)
    const a = win.values.get(plans[0].env)!, b = win.values.get(plans[1].env)!
    expect(a !== b && a.length === 43 && b.length === 43).toBe(true)
    const status: GatewayStatus = await f.command({ kind: 'gatewayStatus' })
    expect(status.clients.find(c => c.harnessId === 'codex-cli')?.connection?.launch).toBe('codex -p smart-flash -m ' + model +
      ' -c model_provider=smart_flash -c shell_environment_policy.set.SMART_FLASH_CODEX_TOKEN=')
    const firstLaunch = status.clients[0]?.connection?.launch
    expect(firstLaunch).toBeTypeOf('string')
    expect(firstLaunch).not.toMatch(/\n|pwsh/)
    const check = await f.command({ kind: 'gatewayCheck', clientId: one.clientId })
    expect(check).toEqual({ ok: true })
    const rotated = await f.command({ kind: 'gatewayRotateClient', clientId: one.clientId })
    const next = win.values.get(plans[0].env)!
    expect(next !== a && rotated.ok).toBe(true)
    expect((await f.post(a)).status).toBe(401)
    const after = await f.command({ kind: 'gatewayRevokeClient', clientId: one.clientId })
    expect(win.values.has(plans[0].env)).toBe(false)
    expect(win.values.get(plans[1].env) === b).toBe(true)
    expect((await f.command({ kind: 'gatewayCheck', clientId: two.clientId })).ok).toBe(true)
    const surface = JSON.stringify([plans, one, two, status, check, after, rotated, win.calls, logs.map(l => l.mock.calls),
      readFileSync(join(f.root, 'gateway/clients.json'), 'utf8'), readFileSync(join(f.root, '.pi/agent/models.json'), 'utf8')])
    expect([a, b, next].some(value => surface.includes(value))).toBe(false)
    expect(surface).toContain('SetValue')
    expect(surface).not.toContain('SetEnvironmentVariable')
    expect(surface).toContain('SendMessageTimeout')
    expect(surface).toContain('-NoProfile')
    expect(f.sent).toHaveLength(0)
  } finally { vi.restoreAllMocks(); await f.close() }
})

it('revokes and leaves the file untouched if storing the variable fails', async () => {
  const win = windows(), f = await ownerFixture(win)
  try {
    const plan = await f.command(codex)
    win.state.failWrite = true
    expect(await f.command(confirm(plan.ticket))).toMatchObject({ ok: false, error: 'ENV_FAILED' })
    expect(win.values.size).toBe(0)
    expect((await f.command({ kind: 'gatewayStatus' })).clients).toHaveLength(0)
    expect(existsSync(join(f.root, '.codex'))).toBe(false)
    win.values.set(plan.env, 'existing')
    expect((await f.command(codex)).error).toBe('ENV_CONFLICT')
    expect(win.values.get(plan.env)).toBe('existing')
  } finally { await f.close() }
})

it.each(['revoke', 'config', 'env', 'both'])('reports what is left after a %s failure on disconnect', async which => {
  const win = windows(), f = await ownerFixture(win)
  try {
    const plan = await f.command(codex)
    const { clientId } = await f.command(confirm(plan.ticket))
    const path = join(f.root, '.codex/config.toml')
    const grants = join(f.root, 'gateway/clients.json'), token = win.values.get(plan.env)!
    if (which === 'revoke') { renameSync(grants, grants + '.old'); mkdirSync(grants) }
    if (which === 'config' || which === 'both') writeFileSync(path + '.lock', 'busy')
    win.state.failDelete = which === 'env' || which === 'both'
    const result = await f.command({ kind: 'gatewayDisconnect', clientId })
    if (which === 'revoke') {
      expect(result).toEqual({ ok: false, error: 'REVOKE_FAILED' })
      expect(win.values.size).toBe(1)
      expect(readFileSync(path, 'utf8')).toContain(plan.env)
      expect((await f.command({ kind: 'gatewayStatus' })).enabled).toBe(false)
    } else {
      expect(result).toMatchObject({ ok: false, revoked: true, configLeft: which !== 'env', envLeft: win.state.failDelete })
      expect((await f.post(token)).status).toBe(401)
      expect(win.values.size).toBe(win.state.failDelete ? 1 : 0)
      expect(existsSync(path) && readFileSync(path, 'utf8').includes(plan.env)).toBe(which !== 'env')
    }
  } finally { await f.close() }
})

it.each([codex, pi])('keeps bridge edits between preview and confirmation, and on disconnect for $harnessId', async cmd => {
  const f = await ownerFixture(), toml = cmd === codex || cmd.harnessId === 'codex-cli'
  try {
    const folder = join(f.root, toml ? '.codex' : '.pi/agent')
    mkdirSync(folder, { recursive: true })
    const path = join(folder, toml ? 'config.toml' : 'models.json')
    const before = toml ? 'model = "original"\n' : '{"providers":{}}'
    const edited = toml ? before + '[mcp_servers.dsh-bridge]\ncommand = "node"\n'
      : '{"mcpServers":{"dsh-bridge":{"command":"node"}},"providers":{}}'
    writeFileSync(path, before)
    const plan = await f.command(cmd)
    writeFileSync(path, edited)
    const { clientId } = await f.command(confirm(plan.ticket))
    expect(copies(path)).toEqual([edited])
    const current = readFileSync(path, 'utf8')
    expect(current).toContain(plan.env)
    expect(current).toContain('dsh-bridge')
    expect((await f.command({ kind: 'gatewayDisconnect', clientId })).ok).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(edited)
  } finally { await f.close() }
})

it.each(['claude-code', 'gemini-cli'])('prepares a PowerShell 5.1 launch only for %s', async harnessId => {
  const win = windows(), f = await ownerFixture(win)
  try {
    const plan = await f.command({ ...codex, harnessId, wire: harnessId === 'claude-code' ? 'anthropic-messages' : 'gemini-generate' })
    expect(plan.action).toBe('launch')
    const result = await f.command(confirm(plan.ticket))
    const { launch } = (await f.command({ kind: 'gatewayStatus' })).clients[0].connection
    expect(launch).toMatch(/^& '.*\.cmd'$/)
    const launcher = join(f.root, 'gateway', 'sf-' + harnessId.split('-')[0] + '.cmd')
    const content = readFileSync(launcher, 'utf8')
    expect(content).toContain('%' + plan.env + '%')
    expect(content).toContain('%*')
    expect(content.includes(win.values.get(plan.env)!)).toBe(false)
    expect(win.broadcasts).toHaveLength(1)
    expect(launch).not.toMatch(/\n|pwsh/)
    expect(launch.includes(win.values.get(plan.env))).toBe(false)
    expect((await f.command({ kind: 'gatewayDisconnect', clientId: result.clientId })).ok).toBe(true)
    expect(win.values.size).toBe(0)
    expect(existsSync(launcher)).toBe(false)
    expect(win.broadcasts).toHaveLength(2)
    for (const done of win.broadcasts.reverse()) done()
    expect(win.values.size).toBe(0)
  } finally { await f.close() }
})

it.each([codex, pi])('removes a pristine file created for $harnessId, keeping the removal backup', async cmd => {
  const f = await ownerFixture()
  try {
    const plan = await f.command(cmd)
    const { clientId } = await f.command(confirm(plan.ticket))
    const path = join(f.root, plan.target.slice(2))
    expect(existsSync(path)).toBe(true)
    expect((await f.command({ kind: 'gatewayDisconnect', clientId })).ok).toBe(true)
    expect(existsSync(path)).toBe(false)
    expect(copies(path)).toHaveLength(1)
  } finally { await f.close() }
})

it('does not restore a pending grant after shutdown before publication', async () => {
  const win = windows()
  const f = await ownerFixture({ connection: { ...win.connection, beforePublish: async () => {
    await f.command({ kind: 'setGatewayEnabled', enabled: false })
  } } })
  try {
    const plan = await f.command(codex)
    expect((await f.command(confirm(plan.ticket))).ok).toBe(false)
    expect((await f.command({ kind: 'setGatewayEnabled', enabled: true })).clients).toHaveLength(0)
    expect(win.values.size).toBe(0)
    expect(existsSync(join(f.root, '.codex/config.toml'))).toBe(false)
  } finally { await f.close() }
})

it('leaves no active orphan if a Windows rotation cannot save its replacement', async () => {
  const win = windows(), f = await ownerFixture(win)
  try {
    const plan = await f.command(codex)
    const { clientId } = await f.command(confirm(plan.ticket))
    win.state.failWrite = true
    const result = await f.command({ kind: 'gatewayRotateClient', clientId })
    expect(result.ok).toBe(false)
    expect((await f.command({ kind: 'gatewayStatus' })).clients).toHaveLength(0)
    expect(win.values.size).toBe(0)
  } finally { await f.close() }
})

it('rejects an existing Codex profile and never replaces user edits on disconnect', async () => {
  const f = await ownerFixture()
  try {
    const dir = join(f.root, '.codex'), profile = join(dir, 'smart-flash.config.toml')
    mkdirSync(dir)
    writeFileSync(profile, 'model = "another"')
    expect((await f.command(codex)).ok).toBe(false)
    renameSync(profile, profile + '.saved')
    const plan = await f.command(codex)
    const { clientId } = await f.command(confirm(plan.ticket))
    writeFileSync(profile, 'model = "another"')
    expect((await f.command({ kind: 'gatewayCheck', clientId })).ok).toBe(false)
    expect(await f.command({ kind: 'gatewayDisconnect', clientId })).toMatchObject({ revoked: true, ok: false })
    expect(readFileSync(profile, 'utf8')).toBe('model = "another"')
  } finally { await f.close() }
})

it.each(['read', 'replace'])('revokes immediately during async rotate %s, with no late credential resurrection', async stage => {
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  let value = '', pause = false
  const wait = async (op: string) => {
    if (pause && stage === op) { pause = false; entered.resolve(); await resume.promise }
  }
  const f = await ownerFixture({ connection: { windows: true, userEnv: {
    async read() { await wait('read'); return value },
    async replace(_, old, next) { await wait('replace'); if (old !== value) throw Error(); value = next },
  } } })
  try {
    const plan = await f.command(codex)
    const [a, b] = await Promise.all([f.command(confirm(plan.ticket)), f.command(confirm(plan.ticket))])
    expect(a.ok && !b.ok).toBe(true)
    const clientId = a.clientId, initial = value
    pause = true
    const rotate = f.command({ kind: 'gatewayRotateClient', clientId })
    await entered.promise
    expect((await f.command({ kind: 'gatewayRotateClient', clientId })).ok).toBe(false)
    const disconnect = f.command({ kind: 'gatewayDisconnect', clientId })
    expect((await f.post(initial)).status).toBe(401)
    expect((await f.command({ kind: 'gatewayStatus' })).clients).toHaveLength(0)
    resume.resolve()
    expect((await rotate).ok).toBe(false)
    expect((await disconnect).ok).toBe(true)
    expect(!value).toBe(true)
  } finally { resume.resolve(); await f.close() }
})

it('persists a scoped launcher across restarts and refuses an edited one', async () => {
  const f = await ownerFixture()
  try {
    const cmd = { ...codex, harnessId: 'claude-code', wire: 'anthropic-messages' } as const
    const plan = await f.command(cmd)
    const path = join(f.root, 'gateway/sf-claude')
    expect(existsSync(path)).toBe(false)
    const result = await f.command(confirm(plan.ticket))
    const script = readFileSync(path, 'utf8')
    expect(script).toContain('exec claude "$@"')
    expect(script).toContain('SMART_FLASH_CLAUDE_CODE_TOKEN')
    const launch = (await f.command({ kind: 'gatewayStatus' })).clients[0].connection.launch
    await f.command({ kind: 'setGatewayEnabled', enabled: false })
    const restarted = await f.command({ kind: 'setGatewayEnabled', enabled: true })
    expect(restarted.clients[0].connection.launch).toBe(launch)
    expect(readFileSync(path, 'utf8')).toBe(script)
    writeFileSync(path, 'user modification')
    expect(await f.command({ kind: 'gatewayDisconnect', clientId: result.clientId })).toMatchObject({
      ok: false, revoked: true, extraLeft: 'sf-claude',
    })
    expect(readFileSync(path, 'utf8')).toBe('user modification')
    expect((await f.command(cmd)).error).toBe('CONFIG_CONFLICT')
  } finally { await f.close() }
})

it('detects and launches the official MiMo binary under its installed name', async () => {
  const pathEnv = { PATH: '' }
  const f = await ownerFixture({ connection: { env: pathEnv } })
  try {
    const bin = join(f.root, 'mimo')
    writeFileSync(bin, '#!/bin/sh\nexit 0\n')
    writeFileSync(bin + '.cmd', '@exit /b 0\r\n')
    chmodSync(bin, 0o700)
    pathEnv.PATH = f.root
    expect((await f.command({ kind: 'gatewayTools' })).installed).toContain('mimo-code')
    const plan = await f.command({ ...pi, harnessId: 'mimo-code' })
    expect((await f.command(confirm(plan.ticket))).ok).toBe(true)
    expect(readFileSync(join(f.root, 'gateway/sf-mimo'), 'utf8')).toContain('exec mimo --model smart_flash/')
  } finally { await f.close() }
})
