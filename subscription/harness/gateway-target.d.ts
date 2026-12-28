import type { CoreWire } from './harness-port.js'

export type GatewayTarget =
  | { kind: 'health' | 'list' | 'unknown' }
  | { kind: 'detail', model: string }
  | { kind: 'infer', wire: CoreWire }
  | { kind: 'count', wire: 'messages' }
  | { kind: 'infer' | 'count', wire: 'gemini', model: string, framing: 'json' | 'sse' | 'json-array' }

export function parseGatewayTarget(method: string, rawUrl: string): GatewayTarget
export function gatewayWireHint(url: string): 'gemini' | 'messages' | undefined
export function isModelId(id: unknown): id is string
