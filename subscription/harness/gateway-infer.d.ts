import type { ServerResponse } from 'node:http'
import type { GatewayWire, GatewayEngine, EncodeOptions, ModelDescriptor } from './gateway-types.js'
import type { MountedCodec } from './gateway-codecs.js'
import type { InboundHeaders } from './loopback-security.js'
import type { AffinityScope, SessionAffinity } from './session-affinity.js'

export function json(res: ServerResponse, status: number, value: unknown): void
export function fail(res: ServerResponse, wire: GatewayWire | undefined, status: number, code: string, param?: string, message?: string): void
export function badRequest(res: ServerResponse, wire: GatewayWire, error: unknown, message?: string): void
export function runInference(engine: GatewayEngine, options: {
  body: Record<string, unknown>
  codec: MountedCodec
  wire: GatewayWire
  framing: NonNullable<EncodeOptions['framing']>
  row: ModelDescriptor
  requestId: string
  scope: AffinityScope
  affinity: SessionAffinity
  incoming: InboundHeaders
  history?: import('./gateway-types.js').GatewayHistory
  words?: (status: number, model: string, error: unknown) => string | undefined
}, res: ServerResponse, signal: AbortSignal): Promise<void>
