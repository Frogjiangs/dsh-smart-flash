/** Type declarations for DSH 0.3 and 0.4 compatibility helpers (A-01, A-02, A-06, A-07, A-11). */

export declare const DSH_SUPPORTED_RANGE: '^0.3.0-rc.2 || ^0.4.0-rc.1'

export interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly pre: readonly (number | string)[]
}

export declare function parseSemver(raw: unknown): ParsedSemver | undefined
export declare function cmpSemver(a: ParsedSemver, b: ParsedSemver): number
export declare function satisfiesDshRange(version: unknown, range?: string): boolean
export declare function isSupportedDshVersion(version: unknown, range?: string): boolean
export declare function abortPropagates(): boolean

export interface MessagesGateCompatInput {
  readonly version?: unknown
  readonly range?: string
  readonly checkAbort?: () => boolean
  readonly extensions?: { register?: unknown; registerHeader?: unknown } | null
  readonly sessionLog?: { registerExclusion?: unknown } | null
}

export type MessagesGateCompatResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly reason: 'unsupported_version' | 'abort_not_synchronous' | 'missing_extensions_api' | 'missing_session_log_api'
      readonly expected: string
      readonly observed: string
    }

export declare function checkMessagesGateCompat(opts?: MessagesGateCompatInput | null): MessagesGateCompatResult

export declare const LIVE_NO_SESSION_CODE: 'SMART_FLASH_LIVE_NO_SESSION'
export declare const EPHEMERAL_AUX_PREFIX: 'ephemeral-aux:'
export declare const BLOCKING_AUX_PURPOSES: ReadonlySet<string>
export declare const DROPPABLE_AUX_PURPOSES: ReadonlySet<string>

export interface EphemeralAuxSessionInput {
  readonly sessionId?: unknown
  readonly purpose?: string
  readonly subscriptionOnly?: boolean
  readonly allowOfficialFallback?: boolean
  readonly droppable?: boolean
  readonly untilOffsetMs?: number
  readonly allowedPurposes?: ReadonlySet<string>
  readonly nextSeq?: () => number
}

export type EphemeralAuxSessionResult =
  | {
      readonly ok: true
      readonly sessionId: string
      readonly ephemeral: boolean
      readonly subscriptionOnly: boolean
      readonly allowOfficialFallback: boolean
      readonly persist: boolean
      readonly untilOffsetMs?: number
    }
  | {
      readonly ok: false
      readonly code: 'SMART_FLASH_LIVE_NO_SESSION'
      readonly message: string
    }

export declare function isEphemeralAuxSessionId(id: unknown): boolean
export declare function resolveEphemeralAuxSession(input?: EphemeralAuxSessionInput): EphemeralAuxSessionResult

export interface CordisGetterContext {
  get?(key: string): unknown
}

export declare function cordisRemoteKeys(namespace: unknown): readonly [string, string] | undefined
export declare function getCordisRemote<T = unknown>(ctx: CordisGetterContext | null | undefined, namespace: string): T | undefined

export declare function hasResumeQueue(ctx: CordisGetterContext | null | undefined): boolean

export declare const OFFERED_COMPAT_FIELDS: Readonly<Record<string, ReadonlySet<string>>>

export type OfferedReasoningEfforts = Record<string, string | null>

export declare function normalizeOfferedEfforts(model: unknown): OfferedReasoningEfforts | undefined
export declare function filterOfferedCompat(api: string | undefined, raw: unknown): Record<string, unknown> | undefined

export interface ChatCatalogModelLike {
  readonly id: string
  readonly type?: 'chat'
  readonly [key: string]: unknown
}

export declare function isChatCatalogModel(model: unknown): model is ChatCatalogModelLike
