import { BlockList, isIP } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-typert-registry'
import { isRemoteJsonValue, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { simulationInvocation, simulationPackage } from './client/remote.ts'

type Handle = (sessionId: string, command: unknown, peer: HostConnectionHandle['browserPeer']) => Promise<unknown>

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'smart-flash/local-owner-required': Record<string, never>
    'smart-flash/session-unavailable': Record<string, never>
    'smart-flash/invalid-snapshot': Record<string, never>
  }
}

const loopback = new BlockList()
loopback.addSubnet('127.0.0.0', 8)
loopback.addAddress('::1', 'ipv6')

/** Machine-wide configuration and read commands allowed when no session is open yet (INV-10.3b). */
const GLOBAL_COMMANDS: ReadonlySet<string> = new Set([
  'read',
  'setTotalLimit',
  'setLimitMode',
  'setSharePolicy',
  'changePlan',
  'saveEndpoints',
  'setOfficial',
  'setModel',
  'setMonthlyResetDay',
  'refresh',
  'setKeepAwake',
  'setKeepWarm',
  'setCompactionPreset',
  'markDifferencesSeen',
  'ackDifferences',
  'rebuildEndpoints',
  'fillAccount',
  'fillProvider',
  'accountCatalog',
  'testQuotaRead',
  'cancelQuotaRead',
  'setQuotaCredential',
  'bindAccount',
  'updateMode', 'installUpdate', 'repairUpdate', 'updateSeen',
  'gatewayStatus', 'setGatewayEnabled', 'setGatewayMeteredPools',
  'gatewayTools', 'gatewayPreview', 'gatewayConnect', 'gatewayCheck', 'gatewayDisconnect',
  'gatewayCreateClient', 'gatewayRotateClient', 'gatewayRevokeClient',
])

function isGlobalCommand(command: unknown): boolean {
  if (command === null || typeof command !== 'object' || Array.isArray(command)) return false
  const kind = (command as { kind?: unknown }).kind
  return typeof kind === 'string' && GLOBAL_COMMANDS.has(kind)
}

class SimulationRemote extends TypertRemoteService {
  private readonly handle: Handle
  constructor(ctx: Context, handle: Handle) {
    super(ctx, simulationInvocation.service)
    this.handle = handle
  }

  async request(sessionId: string | undefined, command: unknown): Promise<unknown> {
    const peer = this.ctx.invocation?.peer
    if (peer?.principal.kind !== 'owner' || peer.signal.aborted || !this.isLocal(peer)) {
      throw new RemoteError('smart-flash/local-owner-required', 'LOCAL_OWNER_REQUIRED', {})
    }
    const sid = sessionId ?? ''
    if (sid === '') {
      if (!isGlobalCommand(command)) {
        throw new RemoteError('smart-flash/session-unavailable', 'This DSH session is not open in the host', {})
      }
    } else if (this.ctx.sessions.get(SessionId(sid)) === undefined) {
      // Resolve only live sessions, not the Gateway's configurable session lookup
      // (which can resume a cold session before executing the handler).
      throw new RemoteError('smart-flash/session-unavailable', 'This DSH session is not open in the host', {})
    }
    const snapshot = await this.handle(sid, command, peer)
    if (!isRemoteJsonValue(snapshot)) {
      throw new RemoteError('smart-flash/invalid-snapshot', 'Smart Flash simulation returned a non-JSON snapshot', {})
    }
    return snapshot
  }

  private isLocal(peer: HostConnectionHandle['browserPeer']): boolean {
    const connection: HostConnectionHandle | undefined = this.ctx.get('connection')
    if (connection?.allowsRemoteAuthorities !== false) return false
    // Gateway carries the admitted Peer but not the source address. Restrict
    // HTTP use to loopback-bound deployments; in-process use has its own Peer.
    const server: { readonly host: string } | undefined = this.ctx.get('webServer')
    if (server === undefined) return peer === connection.browserPeer
    const family = isIP(server.host)
    return family !== 0 && loopback.check(server.host, family === 6 ? 'ipv6' : 'ipv4')
  }
}

export function registerRemote(ctx: Context, handle: Handle): void {
  new SimulationRemote(ctx, handle)
  ctx.typert.register({
    package: simulationPackage,
    face: 'host',
    schemas: [],
    model: { services: [], events: [], objects: [] },
    invocations: [simulationInvocation],
  })
}
