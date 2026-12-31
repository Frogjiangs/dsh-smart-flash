import type { ToolUsage } from './contracts.ts'
import type { GatewayTelemetrySnapshot } from './gateway-telemetry.mjs'

/** Frozen shared host/UI contract for the 0.6.19 Multi-Harness loopback gateway (browser-safe, zero Node imports). */

export const GATEWAY_WIRES = Object.freeze([
  'openai-chat',
  'openai-responses',
  'anthropic-messages',
  'gemini-generate',
] as const)

export type GatewayWire = (typeof GATEWAY_WIRES)[number]

export const GATEWAY_COMMAND_KINDS = Object.freeze([
  'gatewayStatus',
  'setGatewayEnabled',
  'setGatewayMeteredPools',
  'gatewayTools',
  'gatewayPreview',
  'gatewayConnect',
  'gatewayCheck',
  'gatewayDisconnect',
  'gatewayCreateClient',
  'gatewayRotateClient',
  'gatewayRevokeClient',
] as const)

export type GatewayCommandKind = (typeof GATEWAY_COMMAND_KINDS)[number]

export const GATEWAY_ERROR_CODES = Object.freeze([
  'PORT_IN_USE',
  'OWNER_LOCKED',
  'STORE_ERROR',
  'DRAIN_TIMEOUT',
  'NO_ELIGIBLE_MODEL',
] as const)

export type GatewayErrorCode = (typeof GATEWAY_ERROR_CODES)[number]

export type GatewayPhase = 'off' | 'starting' | 'running' | 'stopping' | 'error'

export interface GatewayLeaseCounts {
  readonly held: number
  readonly active: number
  readonly uncertain: number
}

export interface GatewayModelSummary {
  readonly id: string
  readonly wires: readonly GatewayWire[]
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  /** Whether an account that can answer has a model that takes pictures. */
  readonly images?: boolean
}

export interface GatewayClientSummary {
  readonly clientId: string
  readonly harnessId: string
  readonly model: string
  readonly wire: GatewayWire
  readonly maskedPrefix: string
  /** An obsolete connection with a receipt can still be disconnected. */
  readonly removalOnly?: boolean
  readonly connection?: { readonly env: string; readonly launch: string; readonly windows: boolean; readonly changed?: boolean; readonly updateFailed?: boolean
    /** Names of the user's own settings that still send some requests to another service. */ readonly elsewhere?: readonly string[] }
}

export interface GatewayAccount { readonly id: string; readonly route: string; readonly group: string; readonly label: string }

export interface GatewayStatus {
  readonly revision: number
  readonly enabled: boolean
  /** Default false: only hard-stop & live-proven subscription plans admit external harnesses. When true, live-metered built-in pools (e.g. Go/Ollama) also admit strictly while meter confirms remaining quota. Official/PAYG and unproven requires-proof are always forbidden. */
  readonly allowMeteredPools: boolean
  /** True when at least one enabled metered mixed pool exists while strict-only models are empty. */
  readonly meteredPoolAvailable?: boolean
  /** Presence of a configured Go/Ollama pool, even when other subscriptions already supply models. */
  readonly hasMeteredPool?: boolean
  /** Go and Ollama accounts nobody has confirmed, or whose key or provider is new. They get nothing until the user does. */
  readonly meteredPending?: readonly GatewayAccount[]
  /** With pending accounts, whether confirmation would suffice. False without them while saved keys await verification. */
  readonly meteredReady?: boolean
  readonly phase: GatewayPhase
  /** Not running because of an error, yet the next DSH start opens it again. The switch stays on, so the user can turn that off. */
  readonly reopens?: boolean
  /** The disk has not taken this change yet and the owner keeps trying. A restart before then brings the old setting back. */
  readonly unsaved?: 'off' | 'consent'
  readonly port?: number
  readonly activeClients: number
  readonly leases: GatewayLeaseCounts
  readonly telemetry?: GatewayTelemetrySnapshot
  /** This month, kept over restarts. */
  readonly usage?: readonly ToolUsage[]
  readonly capStore?: { readonly unreadable: boolean, readonly rejected: number, readonly unsupported?: boolean }
  readonly models: readonly GatewayModelSummary[]
  readonly clients: readonly GatewayClientSummary[]
  readonly errorCode?: GatewayErrorCode
}

export interface GatewayIssuedToken {
  readonly clientId: string
  readonly token: string
}

export function tokenVariable(id: string) {
  return 'SMART_FLASH_' + id.replace(/-cli$/, '').replaceAll('-', '_').toUpperCase() + '_TOKEN'
}

export type GatewaySelection = Pick<GatewayClientSummary, 'model' | 'wire' | 'harnessId'>
export const isRetiredGemini = (c: { harnessId?: unknown; wire?: unknown }) =>
  c.wire === 'gemini-generate' && (c.harnessId === 'docker-agent' || c.harnessId === 'mini-swe-agent' || c.harnessId === 'openclaude')
export interface GatewayPreview {
  ticket: string
  action: 'created' | 'updated' | 'unchanged' | 'launch'
  target?: string
  /** Exact config keys/entries written inside `target` when `action` is `created` or `updated`. */
  paths?: readonly string[]
  /** Secondary settings file (such as VS Code settings.json) that will also change on connect. */
  settingsTarget?: string
  extra?: string
  windows: boolean
  env: string
}

export type GatewayCommand =
  | { readonly kind: 'gatewayTools' }
  | ({ readonly kind: 'gatewayPreview' } & GatewaySelection)
  | { readonly kind: 'gatewayConnect'; readonly ticket: string }
  | { readonly kind: 'gatewayCheck'; readonly clientId: string }
  | { readonly kind: 'gatewayDisconnect'; readonly clientId: string }
  | { readonly kind: 'gatewayStatus' }
  | { readonly kind: 'setGatewayEnabled'; readonly enabled: boolean }
  /** `accounts`: the ones the user was shown and says yes to. Without it, all that are there. */
  | { readonly kind: 'setGatewayMeteredPools'; readonly allow: boolean; readonly accounts?: readonly string[] }
  | { readonly kind: 'gatewayCreateClient'; readonly harnessId: string; readonly model: string; readonly wire: GatewayWire }
  | { readonly kind: 'gatewayRotateClient'; readonly clientId: string }
  | { readonly kind: 'gatewayRevokeClient'; readonly clientId: string }

export type GatewayCall = (cmd: GatewayCommand) => Promise<unknown>

const KIND_SET = new Set<string>(GATEWAY_COMMAND_KINDS)

export function isGatewayCommandKind(value: unknown): value is GatewayCommandKind {
  return typeof value === 'string' && KIND_SET.has(value)
}
