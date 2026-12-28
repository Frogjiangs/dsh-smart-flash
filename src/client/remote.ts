import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {
  InvocationDescriptor, RemoteResult, TypertRemoteContribution,
} from '@deepseek-ai/dsh-typert-protocol'
import { getCordisRemote } from '../../subscription/dsh-compat.mjs'

export const simulationPackage = 'dsh-smart-flash'
const namespace = 'smartFlashSimulation'

function parseSessionId(value: unknown): string {
  if (value === undefined || value === '') return ''
  if (typeof value !== 'string' || value !== value.trim()) {
    throw new TypeError('Smart Flash requires a valid sessionId')
  }
  return value
}

function parseCommand(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'kind')) {
    throw new TypeError('Smart Flash requires a simulation command')
  }
  const kind = (value as { kind: unknown }).kind
  if (typeof kind !== 'string' || kind.length === 0) throw new TypeError('Smart Flash requires a command kind')
  return value
}

// The Host and Client use the same strict invocation descriptor. The gateway
// validates JSON at the Host; the handler owns the command vocabulary.
export const simulationInvocation = {
  id: `${simulationPackage}#${namespace}/request`,
  service: namespace,
  namespace,
  method: 'request',
  invocation: { kind: 'direct' },
  parameters: [
    {
      name: 'sessionId', wire: 'sessionId', source: 'json', acceptsUndefined: true,
      codec: { mode: 'strict', typeSymbol: 'string', create: () => ({ parse: parseSessionId }) },
    },
    {
      name: 'command', wire: 'command', source: 'json',
      codec: { mode: 'strict', typeSymbol: `${simulationPackage}#SimulationCommand`, create: () => ({ parse: parseCommand }) },
    },
  ],
  result: { mode: 'strict', typeSymbol: `${simulationPackage}#SimulationSnapshot`, create: () => ({ parse: value => value }) },
} satisfies InvocationDescriptor

const contribution = { package: simulationPackage, descriptors: [simulationInvocation] } satisfies TypertRemoteContribution

interface SimulationRemote { request(sessionId: string | undefined, command: unknown): Promise<RemoteResult<unknown>> }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'remote.smartFlashSimulation': SimulationRemote
    'remote:smartFlashSimulation': SimulationRemote
  }
}

// A panel can render multiple times or issue concurrent reads in one plugin
// fiber. Typert owns the contribution and withdraws it when that fiber unloads.
const mounting = new WeakMap<ClientContext['fiber'], Promise<unknown>>()

export async function request(ctx: ClientContext, sessionId: string | undefined, command: unknown): Promise<unknown> {
  const sid = parseSessionId(sessionId)
  parseCommand(command)
  const remote = ctx.remote
  if (!remote.$host.isLoopback) throw new Error('Smart Flash simulation requires a local DSH connection')
  const fiber = ctx.fiber
  let mount = mounting.get(fiber)
  // The namespace is provided by $mount, so it cannot be a static inject of
  // the very same plugin. Look up the live service after the mount settles.
  if (mount === undefined && getCordisRemote<SimulationRemote>(ctx, namespace) === undefined) {
    mount = remote.$mount(contribution).finally(() => { mounting.delete(fiber) })
    mounting.set(fiber, mount)
  }
  if (mount !== undefined) await mount
  const service = getCordisRemote<SimulationRemote>(ctx, namespace)
  if (service === undefined) throw new Error('Smart Flash simulation remote is not mounted')
  const result = await service.request(sid, command)
  if (!result.ok) throw result.error
  return result.value
}
