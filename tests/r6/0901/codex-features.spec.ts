/** Codex 0.180.0 keeps subagents, goals and its questions when it is connected. */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { renderCodexLaunch } from '../../../subscription/harness/templates/launchers.mjs'
import { contentDigest } from '../../../subscription/gateway-launch.ts'
import { model, ownerFixture } from '../0617/owner/fixture.ts'

const preview = { kind: 'gatewayPreview', model, harnessId: 'codex-cli', wire: 'openai-responses' } as const
const off = '[features]\nmulti_agent = false\ngoals = false\n\n[tools.experimental_request_user_input]\nenabled = false\n\n'
const notes = "\n[tui]\nscreen_reader_detection_done = true\n\n[projects.'c:\\work\\a']\ntrust_level = \"trusted\"\n"

it('keeps the Codex model list on the local gateway, including when the port changes', () => {
  const catalog = 'model_catalog_url=http://127.0.0.1:18881/v1/models'
  expect(renderCodexLaunch({ port: 18881 })).toContain(catalog)
  expect(renderCodexLaunch({ base: 'http://127.0.0.1:18881/v1' })).toContain(catalog)
  expect(() => renderCodexLaunch({ base: 'https://elsewhere.invalid/v1' })).toThrow()
  expect(() => renderCodexLaunch({ port: 0 })).toThrow()
})

it('gives Codex an empty list in its own format, and everyone else the usual one', async () => {
  const f = await ownerFixture()
  try {
    const { setup } = await f.command({ kind: 'gatewayConnect', ticket: (await f.command(preview)).ticket })
    const ask = async (query: string, token = /='(.+)'$/.exec(setup)![1]) => {
      const res = await fetch('http://127.0.0.1:' + f.initial.port + '/v1/models' + query, { headers: { authorization: 'Bearer ' + token } })
      return [res.status, await res.json()]
    }
    expect(await ask('?client_version=0.180.0')).toEqual([200, { models: [] }])
    expect(await ask('')).toMatchObject([200, { object: 'list', data: [{ id: model }] }])
    expect((await ask('?client_version=0.180.0', 'x'.repeat(43)))[0]).toBe(401)
  } finally { await f.close() }
})

it.each([
  ['untouched', '', false],
  ['with the notes Codex keeps there', notes, false],
  ['with a provider table the user added', '\n[model_providers.smart_flash] # personal\nrequest_max_retries = 2\n', true],
] as const)('upgrades a 0.9.0 profile only if the new tables fit, %s', async (_, more, changed) => {
  const f = await ownerFixture()
  try {
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: (await f.command(preview)).ticket })
    const profile = join(f.root, '.codex/smart-flash.config.toml'), receipt = join(f.root, 'gateway/connection-' + clientId + '.json')
    const now = readFileSync(profile, 'utf8'), old = now.replace(/\[model_providers\.smart_flash\]\n.*\n\n/, off)
    expect(old).toContain(off)
    expect(now).not.toMatch(/multi_agent|goals|request_user_input/)
    writeFileSync(profile, old + more)
    writeFileSync(receipt, JSON.stringify({ ...JSON.parse(readFileSync(receipt, 'utf8')), extraDigest: contentDigest(old), extraBytes: Buffer.byteLength(old) }))
    f.deps.port = f.initial.port
    await f.command({ kind: 'setGatewayEnabled', enabled: false })
    const { clients } = await f.command({ kind: 'setGatewayEnabled', enabled: true })
    expect(clients[0].connection).toMatchObject({ changed, updateFailed: false })
    expect(readFileSync(profile, 'utf8')).toBe((changed ? old : now) + more)
    expect(await f.command({ kind: 'gatewayDisconnect', clientId })).toMatchObject({ ok: true })
  } finally { await f.close() }
})
