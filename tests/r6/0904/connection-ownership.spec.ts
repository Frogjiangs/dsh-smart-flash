import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { model, ownerFixture } from '../0617/owner/fixture.ts'

const preview = { kind: 'gatewayPreview', model, harnessId: 'copilot-byok', wire: 'openai-chat' } as const
const restart = async (f: Awaited<ReturnType<typeof ownerFixture>>) => {
  f.deps.port = f.initial.port
  await f.command({ kind: 'setGatewayEnabled', enabled: false })
  const status = await f.command({ kind: 'setGatewayEnabled', enabled: true })
  expect(status.phase).toBe('running')
}

describe('VS Code main file and settings have separate owners', () => {
  it.each([false, true])('keeps a legacy empty model list when the old receipt also claimed settings.json (upgrade=%s)', async upgrade => {
    const sees = new Set<string>()
    const f = await ownerFixture({ sees })
    try {
      const p = await f.command(preview)
      const main = join(f.root, p.target.slice(2)), settings = join(f.root, p.settingsTarget.slice(2))
      const c = await f.command({ kind: 'gatewayConnect', ticket: p.ticket })
      expect(c.ok).toBe(true)
      // In 0.9.3 a previously configured sole entry + newly created settings produced the same record as two new files.
      const rc = join(f.root, 'gateway', 'connection-' + c.clientId + '.json')
      const saved = JSON.parse(readFileSync(rc, 'utf8'))
      expect(saved.byokSetting).toBe('created')
      expect(saved.created).toBe(true)
      expect(saved.byokListCreated).toBe(true)
      delete saved.byokListCreated
      writeFileSync(rc, JSON.stringify(saved))
      if (upgrade) sees.add('nanoPlan')
      await restart(f)
      expect(await f.command({ kind: 'gatewayCheck', clientId: c.clientId })).toEqual({ ok: true })
      // A downgrade should not revive an old whole-file deletion claim.
      const corrected = JSON.parse(readFileSync(rc, 'utf8'))
      expect(corrected.created).toBe(false)
      expect(corrected.createdDigest).toBeUndefined()
      const d = await f.command({ kind: 'gatewayDisconnect', clientId: c.clientId })
      expect(d.ok).toBe(true)
      expect(existsSync(settings)).toBe(false)
      expect(existsSync(main)).toBe(true)
      expect(JSON.parse(readFileSync(main, 'utf8'))).toEqual([])
    } finally { await f.close() }
  })

  it.each([undefined, '[]\n', '[]'])('only removes a list the writer actually created (original %j)', async original => {
    const f = await ownerFixture()
    try {
      const p = await f.command(preview)
      const main = join(f.root, p.target.slice(2)), settings = join(f.root, p.settingsTarget.slice(2))
      if (original !== undefined) {
        mkdirSync(dirname(main), { recursive: true })
        writeFileSync(main, original)
      }
      const approved = await f.command(preview)
      const c = await f.command({ kind: 'gatewayConnect', ticket: approved.ticket })
      expect(c.ok).toBe(true)
      await restart(f)
      expect((await f.command({ kind: 'gatewayDisconnect', clientId: c.clientId })).ok).toBe(true)
      expect(existsSync(settings)).toBe(false)
      expect(existsSync(main) ? readFileSync(main, 'utf8') : undefined).toBe(original)
    } finally { await f.close() }
  })

  it.each(['main appeared', 'settings lost the switch'])('rechecks the intended changes at write time if %s', async kind => {
    let afterCheck = () => {}, fakeValue = ''
    const f = await ownerFixture({ connection: { windows: true, userEnv: {
      async read() { return fakeValue },
      async replace(_name, _old, next) { if (next) afterCheck(); fakeValue = next },
    } } })
    try {
      const p = await f.command(preview)
      const main = join(f.root, p.target.slice(2)), settings = join(f.root, p.settingsTarget.slice(2))
      mkdirSync(dirname(main), { recursive: true })
      const appeared = kind === 'main appeared'
      if (!appeared) writeFileSync(settings, '{"chat.agentHost.byokModels.enabled":true}')
      const plan = await f.command(preview)
      expect(plan.action).toBe('created')
      const path = appeared ? main : settings, data = appeared ? '[]\n' : '{"editor.fontSize":17}\n'
      afterCheck = () => writeFileSync(path, data)
      const c = await f.command({ kind: 'gatewayConnect', ticket: plan.ticket })
      expect({ ok: c.ok, error: c.error }).toEqual({ ok: false, error: 'CONFIG_CHANGED' })
      expect(readFileSync(path, 'utf8')).toBe(data)
      expect(existsSync(appeared ? settings : main)).toBe(false)
      expect((await f.command({ kind: 'gatewayStatus' })).clients).toHaveLength(0)
      expect(fakeValue.length).toBe(0)
    } finally { await f.close() }
  })

  it.each(['{}\n', '{\r\n "theme": "Quiet", // keep the comma\r\n}\r\n', '\uFEFF \t\r\n', '', '\n\n', '{ /* mine */ }'])(
    'restores the exact settings after restart and disconnect (original %j)', async original => {
      const f = await ownerFixture()
      try {
        const p = await f.command(preview)
        const main = join(f.root, p.target.slice(2)), settings = join(f.root, p.settingsTarget.slice(2))
        mkdirSync(dirname(settings), { recursive: true })
        writeFileSync(settings, original)
        const c = await f.command({ kind: 'gatewayConnect', ticket: (await f.command(preview)).ticket })
        expect(c.ok).toBe(true)
        expect(readFileSync(settings, 'utf8')).toContain('"chat.agentHost.byokModels.enabled": true')
        await restart(f)
        expect((await f.command({ kind: 'gatewayDisconnect', clientId: c.clientId })).ok).toBe(true)
        expect(existsSync(main)).toBe(false)
        expect(readFileSync(settings, 'utf8')).toBe(original)
      } finally { await f.close() }
    })
})
