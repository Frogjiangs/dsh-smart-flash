export type GatewayHintCode =
  | 'INVALID_MAX_TOKENS' | 'INVALID_THINKING_BUDGET' | 'UNSUPPORTED_BETA' | 'UNAUTHORIZED' | 'INVALID_HOST'
  | 'MODEL_NOT_ALLOWED' | 'NO_SUBSCRIPTION_ROUTE' | 'UPSTREAM_UNAVAILABLE' | 'OWNER_LOCKED' | 'RATE_LIMITED' | 'REQUEST_TOO_LARGE'

/** A value that fails its check is left out of the hint, never repeated. */
export interface GatewayHintContext {
  /** Anything other than 'zh' gives English. */
  readonly lang?: 'en' | 'zh' | undefined
  /** Output limit of the model in tokens. */
  readonly cap?: number | undefined
  /** Client ID from the harness catalogue. */
  readonly client?: string | undefined
  readonly model?: string | undefined
  /** Added to the command when it differs from the CLI default. */
  readonly port?: number | undefined
  /** Name of the token variable, never its value. */
  readonly tokenEnv?: string | undefined
}

export interface GatewayErrorHint {
  /** 'UNKNOWN' stands for any code outside the list. The original code is not repeated. */
  readonly code: GatewayHintCode | 'UNKNOWN'
  readonly hint: string
  /** Absent when no CLI step fixes the problem. May hold the placeholder <client> after `init`. */
  readonly command?: string
}

export const GATEWAY_HINT_CODES: readonly GatewayHintCode[]

/** Why the gateway turned a request away, as far as the user can do something about it. */
export type GatewayRefusal = 'unconfirmed' | 'card' | 'off' | 'limits' | 'next' | 'full' | 'cap' | 'updating' | 'model' | 'wire' | 'search' | 'format' | 'large' | 'crowded'
  | 'closing' | 'moment' | 'none'
export const GATEWAY_REFUSALS: readonly GatewayRefusal[]
/** The sentence a tool prints for it. `model` must come from the grant, never from the request. */
export function gatewayRefusal(reason: GatewayRefusal, context?: { readonly lang?: 'en' | 'zh' | undefined
  readonly model?: string | undefined; readonly at?: number | undefined; readonly guess?: boolean | undefined; readonly now?: number }): string

/** Also accepts the gateway's own names, such as 'model_denied' and 'upstream_error'. */
export function formatGatewayErrorHint(code: unknown, context?: GatewayHintContext): GatewayErrorHint

/** Reads an OpenAI, Anthropic or Gemini error envelope, a bare `{ code }` or an Error.
 * The limit comes from `context.cap`, then from a numeric `cap` or `max_output_tokens` on the error. */
export function enrichGatewayErrorPayload(
  error: unknown, context?: GatewayHintContext & { readonly status?: number | undefined },
): GatewayErrorHint & { readonly status?: number }
