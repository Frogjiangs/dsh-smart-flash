import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { model, ownerFixture } from '../0617/owner/fixture.ts'

const preview = (harnessId: string) => ({ kind: 'gatewayPreview', model, harnessId, wire: 'openai-chat' } as const)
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
  return { path, disconnect, clientId: c.clientId, paths: plan.paths, action: plan.action, target: plan.target }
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

  it.each(['zed', 'openclaw'])('checking %s does not clear a warning when only the insertion receipt differs', async id => {
    const values = new Map<string, string>()
    const f = await ownerFixture({ connection: { windows: true, userEnv: {
      async read(name) { return values.get(name) ?? '' },
      async replace(name, old, next) {
        if ((values.get(name) ?? '') !== old) throw Error('changed')
        if (next) values.set(name, next)
        else values.delete(name)
      },
    } } })
    try {
      const { path, clientId } = await seeded(f, id, '{"userSetting":1}')
      const check = () => f.command({ kind: 'gatewayCheck', clientId })
      const warning = async () => (await f.command({ kind: 'gatewayStatus' })).clients[0].connection.changed
      expect(await check()).toEqual({ ok: true })
      const receipt = join(f.root, 'gateway', 'connection-' + clientId + '.json')
      const saved = JSON.parse(readFileSync(receipt, 'utf8'))
      // An intervening version may update the main digest and leave the older per-path digest behind.
      saved.jsonScope.digest = '0'.repeat(64)
      writeFileSync(receipt, JSON.stringify(saved))
      const original = readFileSync(path)
      await restart(f)
      expect(await warning()).toBe(true)
      expect(await check()).toMatchObject({ ok: false, error: 'CONFIG_CHANGED' })
      expect(await warning()).toBe(true)
      expect(await f.command({ kind: 'gatewayDisconnect', clientId })).toMatchObject({
        revoked: true, configLeft: true, envLeft: false,
      })
      expect(readFileSync(path)).toEqual(original)
      expect(values.size).toBe(0)
      expect(f.sent).toHaveLength(0)
    } finally { await f.close() }
  })

  it.each(['zed', 'openclaw'])('discloses a pre-existing %s entry after a successful disconnect', async id => {
    const f = await ownerFixture()
    try {
      const first = await seeded(f, id)
      const prior = readFileSync(first.path, 'utf8')
      await first.disconnect()
      const { path, clientId, target, action } = await seeded(f, id, prior)
      expect(action).toBe('unchanged')
      await restart(f)
      const result = await f.command({ kind: 'gatewayDisconnect', clientId })
      expect(result).toMatchObject({ ok: true, revoked: true, configLeft: false, configKept: true, target })
      expect(readFileSync(path, 'utf8')).toBe(prior)
      expect((await f.command({ kind: 'gatewayStatus' })).clients).toHaveLength(0)
      expect(f.sent).toHaveLength(0)
    } finally { await f.close() }
  })

  it.each(['zed', 'openclaw'])('does not claim to have kept a %s entry deleted by the user', async id => {
    const f = await ownerFixture()
    try {
      const first = await seeded(f, id)
      const original = readFileSync(first.path, 'utf8')
      await first.disconnect()
      for (const mode of ['entry', 'file', 'renamed']) {
        const { path, clientId, action } = await seeded(f, id, original)
        expect(action).toBe('unchanged')
        const content = mode === 'entry' ? '{"my-settings":42}' : original.replace('"name": "', '"name": "my-')
        if (mode === 'file') unlinkSync(path)
        else writeFileSync(path, content)
        const result = await f.command({ kind: 'gatewayDisconnect', clientId })
        expect(result).toMatchObject({ ok: true, revoked: true, configLeft: false })
        expect(!!result.configKept, mode).toBe(mode === 'renamed')
        if (mode === 'file') expect(existsSync(path)).toBe(false)
        else expect(readFileSync(path, 'utf8')).toBe(content)
      }
      expect(f.sent).toHaveLength(0)
    } finally { await f.close() }
  })

  it.each([['zed', '{"theme":"My Theme"}\n'], ['openclaw', '{"gateway":{"mode":"local"}}\n']])(
    'returns an originally single-line %s file byte for byte, including after an image upgrade', async (id, original) => {
      const sees = new Set<string>(), f = await ownerFixture({ sees, readSight: async () => {} })
      try {
        const { disconnect } = await seeded(f, id, original)
        sees.add('nanoPlan')
        await restart(f)
        expect(await disconnect()).toBe(original)
      } finally { await f.close() }
    })

  it('retains the exact position of a user-added OpenClaw sibling when enabling images', async () => {
    const sees = new Set<string>(), f = await ownerFixture({ sees, readSight: async () => {} })
    try {
      const { path, disconnect } = await seeded(f, 'openclaw', '{\r\n  "models": { "providers": { "mine": {} } }\r\n}\r\n')
      const text = readFileSync(path, 'utf8').replace('"smart-flash": {', '"second": {"input":["text"]},"smart-flash": {')
      expect(text).toContain('"second"')
      writeFileSync(path, text)
      sees.add('nanoPlan')
      await restart(f)
      const actual = readFileSync(path, 'utf8')
      expect(JSON.parse(actual).models.providers['smart-flash'].models[0].input).toEqual(['text','image'])
      expect(actual.replace(/,(\s*)"image"(?=\s*\])/, '')).toBe(text)
      expect(JSON.parse((await disconnect())!).models.providers).toEqual({ mine:{}, second:{input:['text']} })
    } finally { await f.close() }
  })

  it('drops only our empty Zed bucket when the only comment belonged to the departing provider', async () => {
    const f = await ownerFixture()
    try {
      const original = '{\n  "language_models": {\n    "local": {}\n  }\n}\n'
      const { path, disconnect } = await seeded(f, 'zed', original)
      const withNote = readFileSync(path, 'utf8').replace('"tools": true', '"tools": true /* inside provider */')
      expect(withNote).toContain('inside provider')
      writeFileSync(path, withNote)
      expect(await disconnect()).toBe(original)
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
