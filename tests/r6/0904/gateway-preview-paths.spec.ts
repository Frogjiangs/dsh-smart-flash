import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { model, ownerFixture } from '../0617/owner/fixture.ts'

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

describe('gatewayPreview config paths and VS Code settingsTarget (host)', () => {
  it('returns exact owned config paths, allows shrinking settings edit, and rejects newly needed unpreviewed edits', async () => {
    const f = await ownerFixture()
    try {
      const codexPlan = await f.command({ kind: 'gatewayPreview', model, harnessId: 'codex-cli', wire: 'openai-responses' })
      expect(codexPlan.ok).toBe(true)
      expect(codexPlan.paths).toEqual(['model_providers.smart_flash'])
      expect(codexPlan.settingsTarget).toBeUndefined()

      const zedPlan = await f.command({ kind: 'gatewayPreview', model, harnessId: 'zed', wire: 'openai-chat' })
      expect(zedPlan.ok).toBe(true)
      expect(zedPlan.paths).toEqual(['language_models.openai_compatible.smart_flash'])

      const vscodePlan = await f.command({ kind: 'gatewayPreview', model, harnessId: 'copilot-byok', wire: 'openai-chat' })
      expect(vscodePlan.ok).toBe(true)
      expect(vscodePlan.paths).toEqual(['[Smart Flash]'])
      expect(vscodePlan.settingsTarget).toMatch(/settings\.json$/)

      // User enabling the VS Code setting between preview and connect shrinks the write and is allowed.
      const settingsFile = join(f.root, vscodePlan.settingsTarget.slice(2))
      mkdirSync(dirname(settingsFile), { recursive: true })
      const userSettings = JSON.stringify({ 'chat.agentHost.byokModels.enabled': true, 'editor.fontSize': 14 })
      writeFileSync(settingsFile, userSettings, 'utf8')
      const connectAfterUserEnable = await f.command({ kind: 'gatewayConnect', ticket: vscodePlan.ticket })
      expect(connectAfterUserEnable.ok).toBe(true)
      expect(readFileSync(settingsFile, 'utf8')).toBe(userSettings)
      await f.command({ kind: 'gatewayDisconnect', clientId: connectAfterUserEnable.clientId })

      // Reverse TOCTOU: preview omits settingsTarget because setting is already enabled, then setting disappears before connect.
      const noSettingsPlan = await f.command({ kind: 'gatewayPreview', model, harnessId: 'copilot-byok', wire: 'openai-chat' })
      expect(noSettingsPlan.ok).toBe(true)
      expect(noSettingsPlan.settingsTarget).toBeUndefined()
      rmSync(settingsFile, { force: true })
      const rejected = await f.command({ kind: 'gatewayConnect', ticket: noSettingsPlan.ticket })
      expect(rejected).toMatchObject({ ok: false, error: 'CONFIG_CHANGED' })
      expect(existsSync(settingsFile)).toBe(false)
    } finally {
      await f.close()
    }
  })

  it('keeps pre-existing user models in chatLanguageModels.json when only settings.json is created and removed', async () => {
    const f = await ownerFixture()
    try {
      const firstPlan = await f.command({ kind: 'gatewayPreview', model, harnessId: 'copilot-byok', wire: 'openai-chat' })
      expect(firstPlan.ok).toBe(true)
      const mainFile = join(f.root, firstPlan.target.slice(2))
      const settingsFile = join(f.root, firstPlan.settingsTarget.slice(2))

      // Seed an existing chatLanguageModels.json with both the user's own model and our exact entry, and no settings.json.
      const connected = await f.command({ kind: 'gatewayConnect', ticket: firstPlan.ticket })
      expect(connected.ok).toBe(true)
      const ours = JSON.parse(readFileSync(mainFile, 'utf8'))
      await f.command({ kind: 'gatewayDisconnect', clientId: connected.clientId })
      const combined = JSON.stringify([{ name: 'My Custom Local Model', vendor: 'custom' }, ...ours], null, 2) + '\n'
      mkdirSync(dirname(mainFile), { recursive: true })
      writeFileSync(mainFile, combined, 'utf8')
      rmSync(settingsFile, { force: true })

      const plan = await f.command({ kind: 'gatewayPreview', model, harnessId: 'copilot-byok', wire: 'openai-chat' })
      expect(plan.ok).toBe(true)
      expect(plan.action).toBe('unchanged')
      expect(plan.settingsTarget).toMatch(/settings\.json$/)

      const second = await f.command({ kind: 'gatewayConnect', ticket: plan.ticket })
      expect(second.ok).toBe(true)
      expect(existsSync(settingsFile)).toBe(true)
      expect(readFileSync(mainFile, 'utf8')).toBe(combined)

      const disconnected = await f.command({ kind: 'gatewayDisconnect', clientId: second.clientId })
      expect(disconnected.ok).toBe(true)
      expect(existsSync(settingsFile)).toBe(false)
      expect(existsSync(mainFile)).toBe(true)
      expect(readFileSync(mainFile, 'utf8')).toBe(combined)
    } finally {
      await f.close()
    }
  })

  it('protects user models on disconnect and startup upgrade for legacy 0.9.3 receipts that mis-marked created=true, and cleans up settings.json if main file was deleted', async () => {
    const sees = new Set<string>()
    const f = await ownerFixture({ sees })
    try {
      const p1 = await f.command({ kind: 'gatewayPreview', model, harnessId: 'copilot-byok', wire: 'openai-chat' })
      expect(p1.ok).toBe(true)
      const mainFile = join(f.root, p1.target.slice(2))
      const settingsFile = join(f.root, p1.settingsTarget.slice(2))
      const c1 = await f.command({ kind: 'gatewayConnect', ticket: p1.ticket })
      expect(c1.ok).toBe(true)
      const receiptFile = join(f.root, 'gateway', 'connection-' + c1.clientId + '.json')
      const ours = JSON.parse(readFileSync(mainFile, 'utf8'))
      const userModel = { name: 'User Local Model', vendor: 'custom' }
      const combined = JSON.stringify([userModel, ...ours], null, 2) + '\n'
      writeFileSync(mainFile, combined, 'utf8')

      // Simulate a 0.9.3 receipt that recorded created=true + createdDigest over the pre-existing user+ours file.
      const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'))
      receipt.created = true
      receipt.owned = true
      receipt.createdDigest = sha256(combined)
      writeFileSync(receiptFile, JSON.stringify(receipt), 'utf8')

      // 1) Startup upgrade (images flips false -> true) must preserve the user's custom model.
      f.deps.port = f.initial.port
      await f.command({ kind: 'setGatewayEnabled', enabled: false })
      sees.add('nanoPlan')
      const status = await f.command({ kind: 'setGatewayEnabled', enabled: true })
      expect(status.phase).toBe('running')
      expect(await f.command({ kind: 'gatewayCheck', clientId: c1.clientId })).toEqual({ ok: true })
      const afterUpgrade = JSON.parse(readFileSync(mainFile, 'utf8')) as Array<{ name: string }>
      expect(afterUpgrade.some(m => m.name === 'User Local Model')).toBe(true)
      expect(afterUpgrade.some(m => m.name === 'Smart Flash')).toBe(true)

      // 2) Disconnect must remove ONLY our entry and settings.json, preserving User Local Model.
      const disc = await f.command({ kind: 'gatewayDisconnect', clientId: c1.clientId })
      expect(disc.ok).toBe(true)
      expect(existsSync(settingsFile)).toBe(false)
      expect(existsSync(mainFile)).toBe(true)
      const afterDisc = JSON.parse(readFileSync(mainFile, 'utf8')) as Array<{ name: string }>
      expect(afterDisc).toEqual([userModel])

      // 3) If user deleted chatLanguageModels.json before disconnecting, settings.json is still cleaned up.
      rmSync(mainFile, { force: true })
      const p2 = await f.command({ kind: 'gatewayPreview', model, harnessId: 'copilot-byok', wire: 'openai-chat' })
      expect(p2.ok).toBe(true)
      const c2 = await f.command({ kind: 'gatewayConnect', ticket: p2.ticket })
      expect(c2.ok).toBe(true)
      expect(existsSync(settingsFile)).toBe(true)
      rmSync(mainFile, { force: true })
      const disc2 = await f.command({ kind: 'gatewayDisconnect', clientId: c2.clientId })
      expect(disc2.ok).toBe(true)
      expect(existsSync(settingsFile)).toBe(false)
    } finally {
      await f.close()
    }
  })
})
