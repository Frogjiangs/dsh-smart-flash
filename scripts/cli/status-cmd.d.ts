export type StatusWire = 'chat' | 'responses' | 'messages' | 'gemini'

/** The part of fetch that status uses. The global fetch fits. */
export type StatusFetch = (url: string, init: {
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: string
  redirect: 'error'
  signal: AbortSignal
}) => Promise<{ readonly status: number, text(): Promise<string> }>

export interface StatusOptions {
  /** 1 to 65535. Anything else throws a RangeError. */
  port: number
  /** The token itself, read by the caller. A malformed value is reported and never sent. */
  token?: string | undefined
  /** Name of the variable that held the token. Used only in hints. */
  tokenEnvVar?: string | undefined
  lang?: 'en' | 'zh' | undefined
  /** True leaves out `text`. The caller prints the result with JSON.stringify. */
  json?: boolean | undefined
  probeWires?: boolean | undefined
  /** Defaults to a direct socket that ignores proxy settings and never follows a redirect. */
  fetchImpl?: StatusFetch | undefined
  /** Only '127.0.0.1' is accepted. Any other value fails before a request is made. */
  host?: string | undefined
}

export interface StatusModel {
  readonly id: string
  /** Absent when the gateway does not report them. */
  readonly wires?: readonly StatusWire[]
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
}

export interface StatusCheck {
  readonly id: 'listener' | 'auth' | 'models' | 'count-tokens' | 'x-api-key' | 'wrong-token'
  readonly state: 'pass' | 'fail' | 'skip'
  readonly code: string
  readonly action?: string
  readonly command?: string
}

export interface StatusResult {
  readonly ok: boolean
  /** Code of the first failed check. */
  readonly error?: string
  readonly baseUrl: string
  readonly models: readonly StatusModel[]
  readonly checks: readonly StatusCheck[]
}

/** Never calls a model. Sends only GET /v1/models and, with probeWires, POST /v1/messages/count_tokens. */
export function runStatus(options: StatusOptions & { json: true }): Promise<StatusResult>
export function runStatus(options: StatusOptions): Promise<StatusResult & { readonly text?: string }>
