import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { model, ownerFixture } from '../0617/owner/fixture.ts'

const preview = (harnessId: string) => ({ kind: 'gatewayPreview', model, harnessId, wire: 'openai-chat' })
const restart = async (f: Awaited<ReturnType<typeof ownerFixture>>) => {
  f.deps.port = f.initial.port
  await f.command({ kind: 'setGatewayEnabled', enabled: false })
  expect((await f.command({ kind: 'setGatewayEnabled', enabled: true })).phase).toBe('running')
}
type Desk = Awaited<ReturnType<typeof ownerFixture>>
async function seeded(f: Desk, id: string, bytes?: string) {
  const request = preview(id), p = await f.command(request)
  expect(p.ok).toBe(true)
  const path = join(f.root, p.target.slice(2))
  if (bytes !== undefined) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes)
  }
  const plan = await f.command(request)
  expect(plan.ok).toBe(true)
  const c = await f.command({ kind: 'gatewayConnect', ticket: plan.ticket })
  expect(c.ok).toBe(true)
  const disconnect = async () => {
    expect((await f.command({ kind: 'gatewayDisconnect', clientId: c.clientId })).ok).toBe(true)
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined
  }
  return { path, disconnect, clientId: c.clientId, paths: plan.paths }
}

describe('Disconnect removes only the branches created for this connection', () => {
  it.each([
    ['zed', '{\n  "theme": "Quiet Light"\n}\n'],
    ['zed', '{"language_models":{},"inline_completions":false}'],
    ['zed', '{"language_models":{"openai_compatible":{}}}'],
    ['openclaw', '{"mine":123}'],
    ['openclaw', '{"models":{"mode":"merge"}}'],
    ['openclaw', '{"models":{"providers":{}}}'],
    ['nanobot', '{"agents":{"defaults":{}}}'],
    ['nanobot', '{"providers":{},"mine":1}'],
    ['nanobot', '{"providers":{},"modelPresets":{}}'],
  ])('leaves user-owned empty objects in %s, starting with %s', async (id, input) => {
    const f = await ownerFixture()
    try {
      const { disconnect } = await seeded(f, id, input)
      await restart(f)
      expect(JSON.parse((await disconnect())!)).toEqual(JSON.parse(input))
    } finally { await f.close() }
  })

  it.each(['providers', 'modelPresets'])('keeps a pre-existing matching Nanobot %s entry', async saved => {
    const f = await ownerFixture()
    try {
      const sample = await seeded(f, 'nanobot')
      const entry = JSON.parse(readFileSync(sample.path, 'utf8'))[saved]
      expect(entry.smart_flash).toBeDefined()
      expect(await sample.disconnect()).toBeUndefined()
      const input = { [saved]: entry, mine: true }
      const { disconnect, paths } = await seeded(f, 'nanobot', JSON.stringify(input))
      expect(paths).toEqual([(saved === 'providers' ? 'modelPresets' : 'providers') + '.smart_flash'])
      await restart(f)
      expect(JSON.parse((await disconnect())!)).toEqual(input)
    } finally { await f.close() }
  })

  it.each(['zed', 'openclaw', 'nanobot'])('preserves a later sibling under a newly added %s object', async id => {
    const f = await ownerFixture()
    try {
      const { path, disconnect } = await seeded(f, id, '{"untouched":42}')
      const cfg = JSON.parse(readFileSync(path, 'utf8'))
      const parent = id === 'zed' ? cfg.language_models.openai_compatible : id === 'openclaw' ? cfg.models.providers : cfg.providers
      parent.mine = { display: 'User data' }
      writeFileSync(path, JSON.stringify(cfg, null, 2))
      const end = JSON.parse((await disconnect())!)
      expect(end.untouched).toBe(42)
      const kept = id === 'zed' ? end.language_models.openai_compatible : id === 'openclaw' ? end.models.providers : end.providers
      expect(kept).toEqual({ mine: { display: 'User data' } })
      if (id === 'nanobot') expect(end.modelPresets).toBeUndefined()
    } finally { await f.close() }
  })

  it.each(['providers', 'modelPresets'])('disconnect respects edits to a pre-existing Nanobot %s after restart', async saved => {
    const f = await ownerFixture()
    try {
      const sample = await seeded(f, 'nanobot')
      const entry = JSON.parse(readFileSync(sample.path, 'utf8'))[saved]
      await sample.disconnect()
      const { path, disconnect, clientId } = await seeded(f, 'nanobot', JSON.stringify({ [saved]: entry }))
      // 0.9.3 has no per-path removal. It must not claim the whole pair during a downgrade.
      const receipt = JSON.parse(readFileSync(join(f.root, 'gateway', 'connection-' + clientId + '.json'), 'utf8'))
      expect(receipt.owned).toBe(false)
      expect(receipt.jsonScope.added).toHaveLength(1)
      const edited = JSON.parse(readFileSync(path, 'utf8'))
      edited[saved].smart_flash.friendlyName = 'Changed'
      writeFileSync(path, JSON.stringify(edited))
      await restart(f)
      expect(JSON.parse((await disconnect())!)).toEqual({ [saved]: edited[saved] })
    } finally { await f.close() }
  })

  it('keeps a user comment inside the Zed parent inserted at connect', async () => {
    const f = await ownerFixture()
    try {
      const { path, disconnect } = await seeded(f, 'zed', '{\n  "theme": "light"\n}\n')
      const withNote = readFileSync(path, 'utf8').replace('"openai_compatible": {', '"openai_compatible": { // My providers')
      expect(withNote).toContain('My providers')
      writeFileSync(path, withNote)
      await restart(f)
      const text = await disconnect()
      expect(text).toContain('// My providers')
      expect(text).toContain('"theme": "light"')
      expect(text).not.toContain('"smart_flash"')
    } finally { await f.close() }
  })

  it('does not use a changed insertion boundary to remove an existing user object', async () => {
    const f = await ownerFixture()
    try {
      const { path, clientId } = await seeded(f, 'openclaw', '{"models":{"providers":{}}}')
      const receipt = join(f.root, 'gateway', 'connection-' + clientId + '.json')
      const saved = JSON.parse(readFileSync(receipt, 'utf8'))
      expect(saved.jsonScope.added).toEqual(['models.providers.smart-flash'])
      saved.jsonScope.added = ['models']
      writeFileSync(receipt, JSON.stringify(saved))
      const original = readFileSync(path, 'utf8')
      await restart(f)
      const result = await f.command({ kind: 'gatewayDisconnect', clientId })
      expect(result).toMatchObject({ revoked: true, configLeft: true })
      expect(readFileSync(path, 'utf8')).toBe(original)
    } finally { await f.close() }
  })
})
