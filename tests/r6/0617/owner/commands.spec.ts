import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as Flash from '../../../../subscription/index.ts'
import { createRemoteHandler } from '../../../../subscription/host-commands.ts'
import { hostFixture, textReply } from '../../service/host-fixture.ts'
import { model, ownerFixture, peer } from './fixture.ts'

describe('gateway command boundary', () => {
  it('serves a real local owner without a session and creates nothing for OFF', async () => {
    const host = await hostFixture(c => textReply(c.body.model))
    try {
      await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
      const rpc = (command: unknown, caller = host.ctx.connection.browserPeer) => host.ctx.typertGateway.invoke({
        peer: caller, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId: '', command },
      })
      await expect(rpc({ kind: 'gatewayStatus' })).resolves.toMatchObject({
        enabled: false, allowMeteredPools: false, phase: 'off', clients: [], models: [],
      })
      const external = host.ctx.connection.createPeer({ principal: { kind: 'owner' } })
      await expect(rpc({ kind: 'gatewayStatus' }, external)).rejects.toThrow()
      await expect(rpc({ kind: 'gatewayStatus', peer: { principal: { kind: 'owner' } } })).rejects.toThrow()
      expect(existsSync(join(host.home, 'state', 'smart-flash-subscriptions', 'gateway'))).toBe(false)
    } finally { await host.close() }
  })

  it('checks the invocation before panel/log/view code and rejects synthetic identities', async () => {
    const f = await ownerFixture({ off: true })
    try {
      let events = 0
      const handle = createRemoteHandler({ owner: f.owner, ctx: {}, endSignal: f.end.signal,
        record: () => events++, logCommand: () => events++ } as never, {} as never)
      const status = { kind: 'gatewayStatus' }
      await expect(handle('prior-session', status, peer())).rejects.toThrow('LOCAL_OWNER_REQUIRED')
      await expect(handle('', { ...status, peer: peer() })).rejects.toThrow('LOCAL_OWNER_REQUIRED')
      await expect(handle('', status, { ...peer(), principal: { kind: 'share-viewer' } })).rejects.toThrow()
      await expect(handle('', status, { ...peer(), signal: AbortSignal.abort() })).rejects.toThrow()
      await expect(handle('', status, peer())).resolves.toEqual(expect.objectContaining({ enabled: false }))
      expect(events).toBe(0)
      expect(existsSync(join(f.root, 'gateway'))).toBe(false)
      expect(f.reads).toEqual([])
    } finally { await f.close() }
  })

  it('admits only the six exact objects, canonical HTTP IDs, public models and matching wires', async () => {
    const f = await ownerFixture()
    try {
      const create = { kind: 'gatewayCreateClient', harnessId: 'codex-cli', model, wire: 'openai-responses' }
      for (const row of [
        { kind: 'gatewayStatus', signal: null }, { kind: 'setGatewayEnabled', enabled: 1 },
        { kind: 'setGatewayMeteredPools', allow: true, approved: true }, { ...create, baseURL: 'https://example.invalid' },
        { ...create, harnessId: 'codex' }, { ...create, harnessId: 't3-code' }, { ...create, harnessId: 'cursor' },
        { ...create, wire: 'openai-chat' }, { ...create, model: 'not-listed' }, { ...create, wire: 'responses' },
        { kind: 'gatewayRevokeClient', clientId: 'unknown' }, { kind: 'gatewayRotateClient', clientId: 'unknown' },
        { kind: 'setGatewayEnabled', enabled: true, allowMeteredPools: true }, { kind: 'gatewayUnknown' },
      ]) await expect(f.owner.command(row, peer())).rejects.toThrow()
      const before = await f.command({ kind: 'gatewayStatus' })
      expect(before.clients).toEqual([])
      const issued = await f.issue('codex-cli', 'openai-responses')
      expect(Object.keys(issued).sort()).toEqual(['clientId', 'token'])
      const after = await f.command({ kind: 'gatewayStatus' })
      expect(after.revision).toBeGreaterThan(before.revision)
      expect(after.clients).toHaveLength(1)
      expect(JSON.stringify(after)).not.toContain(issued.token)
      const remote = await f.post(issued.token)
      expect(remote.status).toBe(403)
      f.config.current = false
      await expect(f.command({ kind: 'gatewayStatus' })).rejects.toThrow('LOCAL_OWNER_REQUIRED')
    } finally { await f.close() }
  })
})
