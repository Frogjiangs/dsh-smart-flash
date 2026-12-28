import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { platform } from 'node:os'
import { describe, expect, it } from 'vitest'
import { ownerFixture } from './fixture.ts'

const off = { kind: 'setGatewayEnabled', enabled: false } as const
const on = { ...off, enabled: true }
const headers = (token: string) => ({ authorization: 'Bearer ' + token })

describe('persisted grants', () => {
  it('keeps the scope and digest only, replaces one verifier and never resurrects revocations', async () => {
    const f = await ownerFixture()
    try {
      const a = await f.issue('hermes', 'openai-chat'), b = await f.issue('codex-cli', 'openai-responses')
      const dir = join(f.root, 'gateway'), file = join(dir, 'clients.json')
      if (platform() !== 'win32') {
        expect(statSync(dir).mode & 0o777).toBe(0o700)
        expect(statSync(file).mode & 0o777).toBe(0o600)
      }
      const raw = readFileSync(file, 'utf8')
      expect(raw).not.toContain(a.token)
      expect(raw).not.toContain(b.token)
      const saved = JSON.parse(raw).clients[0]
      expect(saved.digest).toMatch(/^[a-f0-9]{64}$/)
      expect(saved.maskedPrefix).toBe(a.token.slice(0, 6) + '…')
      expect(Object.keys(saved).sort()).toEqual(['clientId', 'digest', 'generation', 'harnessId', 'maskedPrefix', 'model', 'wire'])
      const replacement = await f.command({ kind: 'gatewayRotateClient', clientId: a.clientId })
      expect(replacement.token).not.toBe(a.token)
      expect((await f.post(a.token)).status).toBe(401)
      expect((await f.post(replacement.token)).status).toBe(200)
      const catalog = await fetch(f.baseUrl + '/v1/models', { headers: headers(b.token) }).then(r => r.text())
      expect(JSON.parse(catalog).data[0].capabilities.wires).toEqual(['responses'])
      for (const secret of [a.token, b.token, replacement.token, saved.maskedPrefix, saved.digest,
        'TEST_nanoPlan', 'nano-gpt.com', 'TEST_ark', 'volces.com', 'policy', b.clientId]) expect(catalog).not.toContain(secret)
      writeFileSync(file + '.bak', raw)
      const revoke = { kind: 'gatewayRevokeClient', clientId: a.clientId } as const
      for (let n = 0; n < 2; n++) expect((await f.command(revoke)).clients).toHaveLength(1)
      await f.command(off)
      const restarted = await f.command(on)
      const list = 'http://127.0.0.1:' + restarted.port + '/v1/models'
      for (const token of [a.token, replacement.token]) expect((await fetch(list, { headers: headers(token) })).status).toBe(401)
      expect((await fetch(list, { headers: headers(b.token) })).status).toBe(200)
      await f.command(off)
      for (const fileName of ['pool.sqlite', 'clients.json']) {
        const content = readFileSync(join(dir, fileName)).toString()
        for (const text of [a.token, b.token, replacement.token, 'offline-key', 'question', 'Bearer ']) expect(content).not.toContain(text)
      }
    } finally { await f.close() }
  })

  it('rejects corrupt and redirected main files, even with a good backup', async () => {
    const f = await ownerFixture()
    try {
      await f.issue('hermes', 'openai-chat')
      await f.command(off)
      const file = join(f.root, 'gateway', 'clients.json')
      renameSync(file, file + '.bak')
      if (platform() !== 'win32') {
        symlinkSync(file + '.bak', file)
        expect(await f.command(on)).toMatchObject({ phase: 'error', errorCode: 'STORE_ERROR' })
        renameSync(file, file + '.link')
      }
      writeFileSync(file, '{')
      expect(await f.command(on)).toMatchObject({ phase: 'error', errorCode: 'STORE_ERROR', clients: [] })
      expect(existsSync(file + '.bak')).toBe(true)
    } finally { await f.close() }
  })

  it('preserves the old verifier on failed replacement, and closes on failed revocation', async () => {
    const f = await ownerFixture()
    try {
      const { token, clientId } = await f.issue('hermes', 'openai-chat')
      const file = join(f.root, 'gateway', 'clients.json')
      renameSync(file, file + '.original')
      mkdirSync(file)
      await expect(f.command({ kind: 'gatewayRotateClient', clientId })).rejects.toThrow('STORE_ERROR')
      expect((await f.post(token)).status).toBe(200)
      expect(await f.command({ kind: 'gatewayRevokeClient', clientId })).toMatchObject({
        phase: 'error', enabled: false, errorCode: 'STORE_ERROR',
      })
      rmdirSync(file)
      renameSync(file + '.original', file)
      await f.command(on)
      expect((await f.command({ kind: 'gatewayRevokeClient', clientId })).clients).toEqual([])
    } finally { await f.close() }
  })
})
