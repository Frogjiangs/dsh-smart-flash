import { Context } from '@deepseek-ai/cordis'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import { apply as installHostConnection, type HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import { SessionId, SessionLogOffset, type SessionHeader } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { request } from '../../../src/client/remote.ts'
import { registerRemote } from '../../../src/remote.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'share-viewer': {
      readonly kind: 'share-viewer'
      readonly shareId: string
      readonly actor: { providerId: string; tenantId: string; subjectId: string }
    }
  }
}

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
})

class MemoryData extends SessionDataService {
  protected override async createData(header: SessionHeader): Promise<ArraySessionData> {
    return new ArraySessionData({ header, inheritedEventCount: SessionLogOffset(0), events: [] }, this)
  }

  override async open(): Promise<never> {
    throw new Error('this fixture has no persisted sessions')
  }
}

async function fixture(options: { hostname?: string; bindHost?: string; trustedHosts?: string[] } = {}) {
  const host = new Context()
  contexts.push(host)
  if (options.bindHost !== undefined) {
    // Configuration facts of an HTTP deployment; no network listener is started.
    host.provide('webServer')
    host.set('webServer', {
      host: options.bindHost, protocol: 'http:', register: () => () => {}, registerUpgrade: () => () => {},
    })
  }
  await host.plugin(TypertRegistry)
  await host.plugin((ctx: Context) => installHostConnection(ctx, {
    trustedHosts: options.trustedHosts ?? [],
    maxRequestBodyBytes: 1024 * 1024,
  }))
  await host.plugin(RemoteAccess)
  await host.plugin(TypertGateway)
  await host.plugin(SessionStore)
  await host.plugin(MemoryData)

  const connection: HostConnectionHandle | undefined = host.get('connection')
  if (connection === undefined) throw new Error('host connection did not start')
  let peer = options.bindHost === undefined ? connection.browserPeer : connection.createPeer({ principal: { kind: 'owner' } })
  const bridge = connection.createSharedFetchHandler('/api')
  const send = vi.fn(async (input: URL | string, init: RequestInit) => {
    return bridge.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), peer)
  })

  const values = new Map<string, string>()
  const handle = vi.fn(async (sessionId: string, command: unknown): Promise<unknown> => {
    const input = command as { kind: string; scenario?: string }
    if (input.kind === 'scenario' && input.scenario !== undefined) values.set(sessionId, input.scenario)
    return { sessionId, scenario: values.get(sessionId) ?? 'normal' }
  })
  const plugin = host.plugin({
    inject: ['typert', 'typertGateway', 'connection', 'sessions'],
    apply(ctx: Context) { registerRemote(ctx, handle) },
  })
  await plugin

  const clientRoot = new Context()
  contexts.push(clientRoot)
  await clientRoot.plugin(TypertRegistry)
  await clientRoot.plugin((ctx: Context) => installConnection(ctx, {
    interactions: 'none',
    location: { hostname: options.hostname ?? '127.0.0.1' },
    transport: { fetch: send, openStream: async function* () {} },
  }))
  await clientRoot.plugin(clientGateway)
  const panel = clientRoot.plugin({ inject: ['remote'], apply() {} })
  await panel
  const client = panel.ctx

  const open = async (key: string) => {
    const data = await host.sessionData.create(SessionId(key))
    const session = host.sessions.prepare(data, { mode: 'create' })
    const close = host.sessions.enter(session)
    host.sessions.announce(session)
    host.effect(() => close, 'fixture session')
    return close
  }
  return {
    host, client, connection, handle, plugin, open, send,
    setPeer: (next: typeof peer) => { peer = next },
  }
}

describe('Smart Flash simulation over DSH Typert', () => {
  it('loads two live snapshots, mutates one, and reads it back from the host', async () => {
    const f = await fixture({ bindHost: '127.0.0.1' })
    await f.open('alpha')
    await f.open('beta')
    const read = { kind: 'read' }
    await expect(Promise.all([request(f.client, 'alpha', read), request(f.client, 'beta', read)])).resolves.toEqual([
      { sessionId: 'alpha', scenario: 'normal' }, { sessionId: 'beta', scenario: 'normal' },
    ])
    const command = { kind: 'scenario', scenario: 'busy' }
    await expect(request(f.client, 'alpha', command)).resolves.toEqual({ sessionId: 'alpha', scenario: 'busy' })
    await expect(request(f.client, 'alpha', read)).resolves.toEqual({ sessionId: 'alpha', scenario: 'busy' })
    await expect(request(f.client, 'beta', read)).resolves.toEqual({ sessionId: 'beta', scenario: 'normal' })
    expect(f.handle).toHaveBeenCalledWith('alpha', command)
  })

  it('refuses absent and detached sessions without waking or mutating them', async () => {
    const f = await fixture()
    const close = await f.open('alpha')
    close()
    await expect(request(f.client, 'alpha', { kind: 'scenario', scenario: 'busy' }))
      .rejects.toMatchObject({ code: 'smart-flash/session-unavailable' })
    await expect(request(f.client, 'unknown', { kind: 'read' }))
      .rejects.toMatchObject({ code: 'smart-flash/session-unavailable' })
    expect(f.handle).not.toHaveBeenCalled()
  })

  it('refuses anonymous admission and LiveShare even if a policy allows its action', async () => {
    const f = await fixture()
    await f.open('alpha')
    expect(f.connection.admit({ url: 'http://127.0.0.1/api/', headers: new Headers({ host: '127.0.0.1' }) }))
      .toEqual({ rejection: 401 })
    f.host.remoteAccess.registerPolicy('share-viewer', {
      bindings: () => [{
        resource: { kind: 'global' },
        role: { name: 'fixture', resource: 'global', actions: ['smartFlashSimulation/request'] },
      }],
    })
    f.setPeer(f.connection.createPeer({ principal: {
      kind: 'share-viewer', shareId: 'fixture', actor: { providerId: 'test', tenantId: 'test', subjectId: 'test' },
    } }))
    await expect(request(f.client, 'alpha', { kind: 'scenario', scenario: 'busy' }))
      .rejects.toMatchObject({ code: 'smart-flash/local-owner-required' })
    expect(f.handle).not.toHaveBeenCalled()
  })

  it.each([
    { bindHost: '192.168.7.10' },
    { bindHost: '127.0.0.1', trustedHosts: ['fixture.invalid'] },
  ])('refuses owner requests when the host accepts remote connections (%j)', async (options) => {
    const f = await fixture(options)
    await f.open('alpha')
    await expect(request(f.client, 'alpha', { kind: 'read' }))
      .rejects.toMatchObject({ code: 'smart-flash/local-owner-required' })
    expect(f.handle).not.toHaveBeenCalled()
  })

  it('does not send commands from a remote browser authority', async () => {
    const f = await fixture({ hostname: 'fixture.invalid' })
    await expect(request(f.client, 'alpha', { kind: 'read' })).rejects.toThrow('local DSH connection')
    expect(f.send).not.toHaveBeenCalled()
  })

  it('validates wire arguments and snapshots and withdraws its endpoint on unload', async () => {
    const f = await fixture()
    await f.open('alpha')
    await expect(request(f.client, ' alpha ', { kind: 'read' })).rejects.toThrow('valid sessionId')
    await expect(request(f.client, 'alpha', {})).rejects.toThrow('simulation command')
    await expect(f.host.typertGateway.invoke({
      namespace: 'smartFlashSimulation', method: 'request', args: { sessionId: 'alpha', command: [] },
      peer: f.connection.browserPeer,
    })).rejects.toMatchObject({ code: 'gateway/input-invalid' })
    expect(f.handle).not.toHaveBeenCalled()

    f.handle.mockResolvedValueOnce({ sessionId: 'alpha', scenario: 1n })
    await expect(request(f.client, 'alpha', { kind: 'read' }))
      .rejects.toMatchObject({ code: 'smart-flash/invalid-snapshot' })

    await f.plugin.dispose()
    expect(f.host.typert.local.get('smartFlashSimulation/request')).toBeUndefined()
    await expect(request(f.client, 'alpha', { kind: 'read' })).rejects.toThrow()
    expect(f.handle).toHaveBeenCalledTimes(1)
  })
})
