import type { Turn } from './harness-port.js'
import type {
  CoreWire, DecodeContext, EncodeOptions, GatewayCapabilities, GatewayCodecs, GatewayOptions, GatewayWire, StreamEncoder,
} from './gateway-types.js'
import type { InboundHeaders } from './loopback-security.js'

export type FullGatewayConfig = Omit<GatewayOptions, 'mode' | 'codecs'>
export type FullGatewayCodecs = Required<Pick<GatewayCodecs, CoreWire>> & Pick<GatewayCodecs, 'gemini'>
export type FullGatewayOptions = FullGatewayConfig & { mode: 'full', codecs: FullGatewayCodecs }
/** Use the bundled Chat, Responses and Messages codecs. This does not start a listener. */
export function createFullGatewayOptions(options?: FullGatewayConfig): FullGatewayOptions
/** Hosts with a custom assembly must supply all three core wires. */
export function createFullGatewayOptions(codecs: FullGatewayCodecs, options?: FullGatewayConfig): FullGatewayOptions
export interface MountedCodec {
  decode(body: unknown, context: DecodeContext): Turn
  encode(options: EncodeOptions): StreamEncoder
}
export function mountCodecs(codecs: GatewayCodecs, mode?: GatewayOptions['mode']): {
  protocols: Record<CoreWire, MountedCodec> & { gemini?: MountedCodec }
  capabilities: GatewayCapabilities
}
export function decodeHeaders(wire: GatewayWire, incoming: InboundHeaders): NonNullable<DecodeContext['headers']>
