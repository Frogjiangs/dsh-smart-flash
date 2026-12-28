import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { sorted } from '../../../../scripts/cli/config-blocks.mjs'
import { contentDigest, launcher, written } from '../../../../subscription/gateway-launch.ts'
import { getHarness } from '../../../../subscription/harness/templates/index.mjs'
import { shPath } from '../../../../subscription/harness/templates/launchers.mjs'
import { model, ownerFixture } from './fixture.ts'

const read = (file: string) => readFileSync(file, 'utf8')
const restart = async (f: Awaited<ReturnType<typeof ownerFixture>>) => {
  f.deps.port = f.initial.port
  await f.command({ kind: 'setGatewayEnabled', enabled: false })
  return (await f.command({ kind: 'setGatewayEnabled', enabled: true })).clients[0].connection
}

// RC2 used one file in Cline's normal data directory. It hashed the entire document except for the date.
it.each(['original', 'another login', 'edited', 'occupied'])('upgrades the RC2 Cline file (%s)', async kind => {
  const f = await ownerFixture()
  try {
    const plan = await f.command({ kind: 'gatewayPreview', model, harnessId: 'cline', wire: 'openai-chat' })
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: plan.ticket })
    const receipt = join(f.root, 'gateway/connection-' + clientId + '.json'), r = JSON.parse(read(receipt))
    const start = join(f.root, 'gateway/sf-cline'), target = join(f.root, plan.target.slice(2))
    const legacy = '~/.cline/data/settings/smart-flash.json', file = join(f.root, legacy.slice(2))
    const script = ['#!/bin/sh', 'set -e', shPath, ': "$' + '{SMART_FLASH_CLINE_TOKEN:?Missing gateway token}"',
      'export OPENAI_API_KEY="$' + '{SMART_FLASH_CLINE_TOKEN:?Missing gateway token}"',
      'export CLINE_PROVIDER_SETTINGS_PATH="$HOME/.cline/data/settings/smart-flash.json"', 'exec cline "$@"', ''].join('\n')
    const original = read(target), root = JSON.parse(original), provider = root.providers['openai-compatible']
    provider.updatedAt = ''
    const mainDigest = contentDigest(JSON.stringify([['cline', sorted(root)]]))
    writeFileSync(receipt, JSON.stringify({ ...r, target: legacy, ...written({ body: script }), mainDigest }))
    writeFileSync(start, script)
    unlinkSync(target)
    mkdirSync(dirname(file), { recursive: true })
    provider.updatedAt = '2026-12-28T11:01:02.000Z'
    if (kind === 'edited') provider.settings.contextWindow = 2048
    if (kind === 'another login') root.providers.other = { settings: { provider: 'other' } }
    if (kind === 'occupied') writeFileSync(target, '{"custom":"keep"}')
    writeFileSync(file, JSON.stringify(root))
    const modified = kind === 'edited' || kind === 'occupied'
    expect(await restart(f)).toMatchObject({ changed: modified, updateFailed: false })
    if (modified) {
      expect(read(file)).toBe(JSON.stringify(root))
      expect(read(start)).toBe(script)
      if (kind === 'occupied') expect(read(target)).toBe('{"custom":"keep"}')
      return
    }
    expect(read(start)).toContain('CLINE_SANDBOX_DATA_DIR')
    expect(read(target)).toBe(original)
    if (kind === 'another login') expect(JSON.parse(read(file)).providers).toEqual({ other: root.providers.other })
    else expect(existsSync(file)).toBe(false)
    expect(await restart(f)).toMatchObject({ changed: false, updateFailed: false })
    expect(await f.command({ kind: 'gatewayCheck', clientId })).toEqual({ ok: true })
    expect((await f.command({ kind: 'gatewayDisconnect', clientId })).ok).toBe(true)
    expect([start, target].some(path => existsSync(path))).toBe(false)
    expect(f.sent).toHaveLength(0)
  } finally { await f.close() }
})

it('keeps the old Continue launcher if it changes while the new one is being prepared', async () => {
  let edit: (() => void) | undefined
  const f = await ownerFixture({ connection: { beforePublish: () => edit?.() } })
  try {
    const plan = await f.command({ kind: 'gatewayPreview', model, harnessId: 'continue', wire: 'openai-chat' })
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: plan.ticket })
    const receipt = join(f.root, 'gateway/connection-' + clientId + '.json'), r = JSON.parse(read(receipt))
    const start = join(f.root, 'gateway/sf-continue'), next = start + '.yaml'
    const { was } = launcher(join(f.root, 'gateway'), {}, false, getHarness('continue')!,
      { model, port: r.port, wire: 'chat', tokenEnvVar: 'SMART_FLASH_CONTINUE_TOKEN' }).extra!
    unlinkSync(next)
    writeFileSync(start, was!.body, { mode: 0o700 })
    writeFileSync(receipt, JSON.stringify({ ...r, extra: 'sf-continue', ...written(was!) }))
    edit = () => writeFileSync(start, '# mine')
    expect(await restart(f)).toMatchObject({ changed: true })
    expect(read(start)).toBe('# mine')
    expect(existsSync(next)).toBe(false)
  } finally { await f.close() }
})

it('does not adopt retry settings added by the user to a current Codex provider', async () => {
  const f = await ownerFixture()
  try {
    const plan = await f.command({ kind: 'gatewayPreview', model, harnessId: 'codex-cli', wire: 'openai-responses' })
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: plan.ticket })
    const file = join(f.root, plan.target.slice(2))
    const edited = read(file) + 'request_max_retries = 0\nstream_max_retries = 0\n'
    writeFileSync(file, edited)
    expect(await restart(f)).toMatchObject({ changed: true })
    expect((await f.command({ kind: 'gatewayDisconnect', clientId })).configLeft).toBe(true)
    expect(read(file)).toBe(edited)
  } finally { await f.close() }
})
