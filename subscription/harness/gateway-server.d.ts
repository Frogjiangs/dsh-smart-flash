import type { Gateway, GatewayEngine, GatewayOptions } from './gateway-types.js'

export type * from './gateway-types.js'
export { createFullGatewayOptions } from './gateway-codecs.mjs'
export function createGateway(engine: GatewayEngine, options?: GatewayOptions): Promise<Gateway>
