/** K2 · 测试替身：照 DeepSeek Harness（DSH）0.3.0-rc.2 源码写的 Messages 适配器与扩展注册表。
 *
 * 开发工作区的 node_modules 里没有 `@deepseek-ai/dsh-llm-deepseek` 和
 * `@deepseek-ai/dsh-deepseek-llm-api-extensions`（DESIGN §12-6），所以这里按源码原样复刻调用顺序。
 * 运行时只依赖 `@deepseek-ai/cordis` 和 `@deepseek-ai/dsh-llm`（`wireCounter` 另外用 vitest 的 `vi.stubGlobal`）。
 * 不联网、不读凭据、不碰 DSH 数据目录。
 *
 * 对应的 DSH 源码（M = E:/APP/DeepSeek Harness/resources/app/dsh/node_modules/@deepseek-ai）：
 * - FakeExtensionRegistry：M/dsh-deepseek-llm-api-extensions/src/index.ts
 *     常量 38-46；freezeJson 48-55；acceptAll 57-65；abortable 67-80；
 *     register 101-121；prepare 131-161；registerHeader 170-192；headers 202-220；warnHeader 222-226。
 *     运行时文件 M/dsh-deepseek-llm-api-extensions/lib/index.js 同逻辑（48-173 行）。
 * - MessagesDouble.stream：M/dsh-llm-deepseek/src/adapter.ts generate 70-94 + request 96-190
 *     （运行时 M/dsh-llm-deepseek/lib/index.js 2319-2425 行对应 request）。
 *     - consumer/signal/watchdog/live：70-74、99、106 行
 *     - 缺凭据：103-104 行
 *     - 循环与 live.throwIfAborted：113-114 行
 *     - 序列化：127 行（src/serialize.ts，effort 默认值 147 行、thinking/output_config 155-156 行）
 *     - messagesURL / requestIdentity：130-135 行（src/messages-api.ts 14-17 行）
 *     - prepareRequestExtensions：136-143 行（src/request-extensions.ts 21-59 行，撞名检查 35-39 行）
 *     - live.throwIfAborted 后同步组 headers 并 fetch：144-164 行
 *     - !response.ok、文件重试 continue、providerError：165-176 行
 *     - extensions.accept、EMPTY_RESPONSE、translate(parseSse)：177-180 行
 *     - 账号 onRequestError（QUOTA → ACCOUNT_QUOTA）：M/dsh-llm-deepseek-account/src/index.ts 53-70 行
 *     - generate 的 catch（options.signal.aborted → ABORTED / LlmError / TRANSPORT）：src/adapter.ts 81-85 行
 * - 错误分类：M/dsh-llm-deepseek/src/transport.ts 34-48 行（providerError）。
 * - SSE：M/dsh-llm-deepseek/src/sse.ts 13-28 行（parseSse）；translate：src/translate.ts 127-193 行（简化到文字/思考/工具块）。
 *
 * 替身自己的观测字段（测试用，不是 DSH 的一部分）：
 * - prepareCalls：MessagesDouble.prepareCall 被调用的次数。
 * - imagesSent：真正写进 Messages body 的 image 块累计数。
 * - requests：真正发出（调用 fetch 前 live 尚未中止）的请求记录，含解析后的 body 与小写 header 名。
 * - wireCounter 的 fetches / messages / others / refused 记录。
 */
import { vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  errorChain, isContextWindowExceededError, isQuotaExceededError, LlmAdapter, LlmError,
  type BuiltinLlmFailureCode, type ContentBlock, type GenerateOptions, type LlmModelReasoningInfo,
  type LlmResolvedModelInfo, type PreparedAdapterCall, type ReasoningEffortId, type StreamChunk,
  type TokenUsage, type ToolCallId,
} from '@deepseek-ai/dsh-llm'

/** Same value as ACCOUNT_URL in subscription/account-line.ts (K1); local so this double stands alone. */
const ACCOUNT_URL = 'https://api.deepseek.com/anthropic'
const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`

// ============================================================================
// FakeExtensionRegistry — DSH/dsh-deepseek-llm-api-extensions/src/index.ts
// ============================================================================

/** Lowercase `x-deepseek-harness-` name of hyphen-separated ASCII letters and digits. (src 39) */
const HEADER_NAME = /^x-deepseek-harness-[0-9a-z]+(?:-[0-9a-z]+)*$/u
/** Adapter-reserved headers. (src 40-44) */
const ADAPTER_HEADERS = new Set([
  'x-deepseek-harness-user-id',
  'x-deepseek-harness-session-id',
  'x-deepseek-harness-compact',
])
/** Non-empty printable ASCII; spaces and tabs only between visible characters. (src 46) */
const HEADER_VALUE = /^[\x21-\x7e](?:[\t\x20-\x7e]*[\x21-\x7e])?$/u

/** Request facts visible to field providers. Shape of DeepSeekLlmApiExtensionRequest (src types.ts 25-40). */
export interface ExtensionFieldRequest {
  /** Parsed hostname of the outgoing Messages request. */
  readonly hostname: string
  /** Base Messages body before extension fields are merged. */
  readonly body: Readonly<Record<string, unknown>>
  /** Cancellation for request preparation. */
  readonly signal: AbortSignal
  readonly sessionId?: string
  readonly purpose?: string
}

/** Request identity visible to header providers. Runtime also carries `signal` (adapter.ts 132). */
export interface ExtensionHeaderRequest {
  readonly signal?: AbortSignal
  readonly sessionId?: string
  readonly purpose?: string
}

export interface ExtensionFieldResult {
  readonly value: unknown
  accept?(): void | Promise<void>
}

export interface ExtensionFieldProvider {
  prepare(request: ExtensionFieldRequest): ExtensionFieldResult | undefined | Promise<ExtensionFieldResult | undefined>
}

export interface ExtensionHeaderProvider {
  value(request: ExtensionHeaderRequest): string | undefined
}

export interface PreparedExtensions {
  readonly fields: Readonly<Record<string, unknown>>
  accept(): Promise<void>
}

/** Recursively freeze a fresh structured clone. (src 48-55) */
function freezeJson<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Array.isArray(value) ? value : Object.values(value as Record<string, unknown>)) freezeJson(child)
    Object.freeze(value)
  }
  return value
}

/** Settle every acceptance callback before reporting failures. (src 57-65) */
async function acceptAll(callbacks: readonly (() => void | Promise<void>)[]): Promise<void> {
  const outcomes = await Promise.allSettled(callbacks.map(callback => Promise.resolve().then(callback)))
  const failures: unknown[] = outcomes
    .filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
    .map(outcome => outcome.reason as unknown)
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'DeepSeek LLM API extension acceptance failed')
}

/** Stop awaiting provider work when the containing model request is cancelled. (src 67-80) */
async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  const onAbort = (): void => { aborted.reject(signal.reason) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const result = await Promise.race([work, aborted.promise])
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Registry of independently owned top-level fields and request headers for official DeepSeek requests.
 * Line-for-line replica of DeepSeekLlmApiExtensionRegistry (src/index.ts 83-227). Service name
 * `deepseekLlmApiExtensions`, same as DSH.
 */
export class FakeExtensionRegistry extends Service {
  private readonly providers = new Map<string, ExtensionFieldProvider>()
  /** Fields whose preparation failure was already logged; later failures stay silent. */
  private readonly warnedFields = new Set<string>()
  private readonly headerProviders = new Map<string, ExtensionHeaderProvider>()
  /** Headers whose omission was already logged; later omissions stay silent. */
  private readonly warnedHeaders = new Set<string>()

  constructor(ctx: Context) {
    super(ctx, 'deepseekLlmApiExtensions')
  }

  /** Register the sole provider of one top-level request field. Registration is effect-scoped. (src 101-121) */
  register(field: string, provider: ExtensionFieldProvider): () => Promise<void> {
    const fieldName = field
    if (fieldName.length === 0 || fieldName.trim() !== fieldName) {
      throw new Error('deepseek-llm-api-extensions: field must be a non-blank trimmed string')
    }
    const providers = this.providers
    const erased = provider
    return this.ctx.effect(() => {
      if (providers.has(fieldName)) {
        throw new Error(`deepseek-llm-api-extensions: field ${JSON.stringify(fieldName)} is already registered`)
      }
      providers.set(fieldName, erased)
      return () => {
        providers.delete(fieldName)
      }
    }, `deepseekLlmApiExtensions.register(${JSON.stringify(fieldName)})`)
  }

  /**
   * Prepare every currently registered field from one immutable base request. (src 131-161)
   * A provider whose preparation throws, or whose value cannot be cloned, is omitted from this request;
   * the first such failure per field is logged. Only cancellation rejects.
   */
  async prepare(request: ExtensionFieldRequest): Promise<PreparedExtensions> {
    request.signal.throwIfAborted()
    const entries = [...this.providers.entries()]
    const prepared = await abortable(Promise.all(entries.map(async ([field, provider]) => {
      try {
        const result = await provider.prepare(request)
        return result === undefined ? undefined : { field, value: freezeJson(structuredClone(result.value)), result }
      } catch (error) {
        if (!request.signal.aborted && !this.warnedFields.has(field)) {
          this.warnedFields.add(field)
          this.ctx.logger.warn(`deepseek-llm-api-extensions: omitting field ${JSON.stringify(field)} from this request because its preparation failed: %o`, error)
        }
        return undefined
      }
    })), request.signal)
    const fields: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    const callbacks: Array<() => void | Promise<void>> = []
    for (const item of prepared) {
      if (item === undefined) continue
      const { field, value, result } = item
      fields[field] = value
      const accept = result.accept
      if (accept !== undefined) callbacks.push(accept.bind(result))
    }
    Object.freeze(fields)
    let acceptance: Promise<void> | undefined
    return {
      fields,
      accept: () => acceptance ??= acceptAll(callbacks),
    }
  }

  /** Register the sole provider of one request header for the calling fiber. (src 170-192) */
  registerHeader(name: string, provider: ExtensionHeaderProvider): () => Promise<void> {
    const headerName = name
    if (!HEADER_NAME.test(headerName)) {
      throw new Error(`deepseek-llm-api-extensions: header ${JSON.stringify(headerName)} must be a lowercase x-deepseek-harness- name of hyphen-separated ASCII letters and digits`)
    }
    if (ADAPTER_HEADERS.has(headerName)) {
      throw new Error(`deepseek-llm-api-extensions: header ${JSON.stringify(headerName)} is reserved by the adapter`)
    }
    const providers = this.headerProviders
    const erased: ExtensionHeaderProvider = provider
    return this.ctx.effect(() => {
      if (providers.has(headerName)) {
        throw new Error(`deepseek-llm-api-extensions: header ${JSON.stringify(headerName)} is already registered`)
      }
      providers.set(headerName, erased)
      return () => {
        providers.delete(headerName)
      }
    }, `deepseekLlmApiExtensions.registerHeader(${JSON.stringify(headerName)})`)
  }

  /**
   * Compute every currently registered header for one model request. (src 202-220)
   * A provider that returns `undefined` contributes nothing. A provider that throws, or returns a value
   * other than non-empty printable ASCII without leading or trailing whitespace, is omitted.
   */
  headers(request: ExtensionHeaderRequest): Readonly<Record<string, string>> {
    const headers: Record<string, string> = {}
    for (const [name, provider] of this.headerProviders) {
      let value: string | undefined
      try {
        value = provider.value(request)
      } catch (error) {
        this.warnHeader(name, 'its provider failed: %o', error)
        continue
      }
      if (value === undefined) continue
      if (!HEADER_VALUE.test(value)) {
        this.warnHeader(name, 'its value cannot be sent verbatim as an HTTP field value')
        continue
      }
      headers[name] = value
    }
    return Object.freeze(headers)
  }

  private warnHeader(name: string, reason: string, ...args: unknown[]): void {
    if (this.warnedHeaders.has(name)) return
    this.warnedHeaders.add(name)
    this.ctx.logger.warn(`deepseek-llm-api-extensions: omitting header ${JSON.stringify(name)} from this request because ${reason}`, ...args)
  }
}

// ============================================================================
// MessagesDouble — DSH/dsh-llm-deepseek/src/adapter.ts
// ============================================================================

const EFFORT_IDS = ['off', 'low', 'high', 'max'] as const
const EFFORT_NAMES: Readonly<Record<(typeof EFFORT_IDS)[number], string>> = { off: 'Off', low: 'Low', high: 'High', max: 'Max' }
const REASONING_EFFORTS: readonly LlmModelReasoningInfo['efforts'][number][] = EFFORT_IDS.map(id => ({
  id: id as ReasoningEffortId,
  name: EFFORT_NAMES[id],
}))

/** Resolve the messages URL like src/messages-api.ts messagesApiRoot (14-17): strip trailing slashes,
 * append /v1 unless the path already ends with /v1, then /messages. (adapter.ts 130) */
function messagesUrl(baseURL: string): string {
  const base = baseURL.replace(/\/+$/u, '')
  const root = new URL(base).pathname.endsWith('/v1') ? base : `${base}/v1`
  return `${root}/messages`
}

/** Classify HTTP and in-band Messages errors — src/transport.ts providerError (34-48). */
function providerError(raw: unknown, status: number | undefined, headers?: Headers): LlmError {
  const envelope = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
  const error = typeof envelope['error'] === 'object' && envelope['error'] !== null ? envelope['error'] as Record<string, unknown> : {}
  const message = typeof error['message'] === 'string' ? error['message'] : `DeepSeek Messages request failed (${status ?? 'stream error'})`
  const type = typeof error['type'] === 'string' ? error['type'] : ''
  const detail = `${type} ${typeof error['code'] === 'string' ? error['code'] : ''} ${message}`
  let code: BuiltinLlmFailureCode
  if (status === 401 || status === 403 || ['authentication_error', 'permission_error'].includes(type)) code = 'AUTH'
  else if (isQuotaExceededError(detail) || status === 402) code = 'QUOTA'
  else if (status === 429 || type === 'rate_limit_error') code = 'RATE_LIMIT'
  else if (isContextWindowExceededError(detail)) code = 'CONTEXT_WINDOW_EXCEEDED'
  else if (status === 400 || status === 413 || type === 'invalid_request_error') code = 'INVALID_REQUEST'
  else if ((status !== undefined && status >= 500) || ['api_error', 'overloaded_error'].includes(type)) code = 'SERVER'
  else code = status === undefined ? 'SERVER' : `HTTP_${status}`
  // Retry-After / request identity (transport.ts 48-53) are not needed by the gate tests.
  void headers
  return new LlmError(message, code, status === undefined ? {} : { status })
}

export interface MessagesDoubleOptions {
  readonly ctx: Context
  /** Default ACCOUNT_URL (https://api.deepseek.com/anthropic). */
  readonly baseURL?: string
  /** Docs say credentials never cross the projection; the double only asks "signed in?". Defaults to true. */
  readonly signedIn?: () => boolean
  /** Simulate a DSH that never calls the extension hooks (skips prepare() and headers()). */
  readonly skipExtensions?: boolean
  /** Applied after minimal serialize, before prepare — lets tests tamper with the body. */
  readonly mutateBody?: (body: Record<string, unknown>) => void
  /** Mirror RequestFiles.retry (adapter.ts 172): the first non-OK response loops once more. */
  readonly fileRetryOnce?: boolean
}

export interface MessagesDoubleRequest {
  readonly url: string
  readonly body: Record<string, unknown>
  readonly headers: Readonly<Record<string, string>>
}

/** DeepSeek Messages adapter double registered for provider 'deepseek-account'. */
export class MessagesDouble extends LlmAdapter {
  readonly ctx: Context
  readonly baseURL: string
  /** Number of times prepareCall was called. */
  prepareCalls = 0
  /** Image blocks actually written into a Messages body. */
  imagesSent = 0
  /** Requests that reached fetch (live signal not aborted before dispatch). */
  readonly requests: MessagesDoubleRequest[] = []
  private readonly signedIn: () => boolean
  private readonly skipExtensions: boolean
  private readonly mutateBody: ((body: Record<string, unknown>) => void) | undefined
  private readonly fileRetryOnce: boolean

  constructor(opts: MessagesDoubleOptions) {
    super()
    this.ctx = opts.ctx
    this.baseURL = opts.baseURL ?? ACCOUNT_URL
    this.signedIn = opts.signedIn ?? (() => true)
    this.skipExtensions = opts.skipExtensions === true
    this.mutateBody = opts.mutateBody
    this.fileRetryOnce = opts.fileRetryOnce === true
  }

  override providerInfo(provider: string) {
    return { id: provider, name: 'DeepSeek Account' }
  }

  private modelInfo(provider: string, model: string): LlmResolvedModelInfo {
    return {
      provider,
      id: model,
      name: model,
      inputModalities: ['text', 'image'],
      context: { contextWindow: 1_048_576 },
      reasoning: { efforts: REASONING_EFFORTS, defaultEffort: 'high' as ReasoningEffortId },
    }
  }

  override async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return this.modelInfo(provider, model)
  }

  override async prepareCall(provider: string, model: string, _signal?: AbortSignal): Promise<PreparedAdapterCall> {
    this.prepareCalls++
    return { model: this.modelInfo(provider, model), stream: o => this.stream(o) }
  }

  /** Minimal serialize (src/serialize.ts): text/thinking/tool/image blocks, explicit thinking level
   * (`options.reasoningEffort ?? 'high'`, serialize.ts 147), thinking/output_config (155-156). */
  private serialize(options: GenerateOptions): Record<string, unknown> {
    const effort = options.reasoningEffort === undefined ? 'high' : String(options.reasoningEffort)
    if (!['off', 'low', 'high', 'max'].includes(effort)) {
      throw new LlmError(`DeepSeek Messages does not support reasoning effort ${effort}`, 'UNSUPPORTED_REASONING_EFFORT')
    }
    const messages: { role: string; content: Record<string, unknown>[] }[] = []
    for (const message of options.messages) {
      if (message.role === 'system' || message.role === 'developer') continue
      const role = message.role === 'assistant' ? 'assistant' : 'user'
      const content: Record<string, unknown>[] = []
      for (const block of message.content) {
        if (block.type === 'text') {
          if (block.text.length > 0) content.push({ type: 'text', text: block.text })
        } else if (block.type === 'image') {
          this.imagesSent++
          const mediaType = (block.attachment as { mediaType?: unknown }).mediaType
          content.push({ type: 'image', source: { type: 'base64', media_type: typeof mediaType === 'string' ? mediaType : 'image/png', data: 'TEST_ONLY_image_bytes' } })
        } else if (block.type === 'reasoning') {
          content.push({ type: 'thinking', thinking: block.text })
        } else if (block.type === 'tool-call') {
          let input: unknown = {}
          try { input = JSON.parse(block.arguments) } catch { input = {} }
          content.push({ type: 'tool_use', id: block.id, name: block.name, input: typeof input === 'object' && input !== null && !Array.isArray(input) ? input : {} })
        }
      }
      if (content.length > 0) messages.push({ role, content })
    }
    return {
      model: options.model,
      stream: true,
      messages,
      max_tokens: options.maxTokens,
      thinking: { type: effort === 'off' ? 'disabled' : 'enabled' },
      ...(effort === 'off' ? {} : { output_config: { effort } }),
    }
  }

  /** adapter.ts generate (70-94): wraps request, aborts consumer in finally, maps failures. */
  override async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const consumer = new AbortController()
    const signal = options.signal === undefined ? consumer.signal : AbortSignal.any([consumer.signal, options.signal])
    // idleWatchdog(signal, ...) is AbortSignal.any([signal, timeout]) in DSH (dsh-timeout/src/index.ts:144).
    const watchdog = AbortSignal.any([signal, new AbortController().signal])
    const iterator = this.request(options, watchdog)
    try {
      while (true) {
        const next = await iterator.next()
        if (next.done) return
        yield next.value
      }
    } catch (error) {
      // timeoutOf(watchdog.signal, 'MESSAGES_IDLE') is never set here (no idle watchdog in the double).
      if (options.signal?.aborted) throw new LlmError('DeepSeek Messages request aborted', 'ABORTED', { cause: error })
      if (error instanceof LlmError) throw error
      throw new LlmError('DeepSeek Messages transport failed', 'TRANSPORT', { cause: error })
    } finally {
      consumer.abort()
      void iterator.return(undefined).catch(() => {})
    }
  }

  private async *request(options: GenerateOptions, signal: AbortSignal): AsyncGenerator<StreamChunk> {
    signal.throwIfAborted()
    if (!this.signedIn()) {
      // Account adapter's missingCredential (dsh-llm-deepseek-account/src/index.ts 73-76).
      throw new LlmError('Sign in to DeepSeek to use the account provider. The request destination must allow account authentication.', 'ACCOUNT_SIGN_IN_REQUIRED')
    }
    const revoked = new AbortController()
    const live = AbortSignal.any([signal, revoked.signal])
    try {
      let retried = false
      while (true) {
        live.throwIfAborted()
        const body = this.serialize(options)
        this.mutateBody?.(body)
        const url = messagesUrl(this.baseURL)
        const requestIdentity = {
          signal: live,
          ...(options.sessionId === undefined ? {} : { sessionId: String(options.sessionId) }),
          ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
        }
        let fields: Readonly<Record<string, unknown>> = {}
        let accept: (() => Promise<void>) | undefined
        if (!this.skipExtensions) {
          const registry = this.ctx.get('deepseekLlmApiExtensions') as FakeExtensionRegistry | undefined
          if (registry !== undefined) {
            // request-extensions.ts 28-33: preparation failure is REQUEST_EXTENSION with the cause chain.
            let prepared: PreparedExtensions
            try {
              prepared = await registry.prepare({ body, ...requestIdentity, hostname: new URL(url).hostname })
            } catch (error) {
              throw new LlmError(`DeepSeek request extension preparation failed: ${errorChain(error)}`, 'REQUEST_EXTENSION', { cause: error })
            }
            // request-extensions.ts 34-39: a contributed field colliding with the base body throws before fetch.
            const names = Object.keys(prepared.fields)
            for (const field of names) {
              if (Object.hasOwn(body, field)) {
                throw new LlmError(`DeepSeek request extension field ${JSON.stringify(field)} collides with the base request`, 'REQUEST_EXTENSION')
              }
            }
            fields = prepared.fields
            accept = prepared.accept
          }
        }
        live.throwIfAborted()
        const payload = JSON.stringify({ ...body, ...fields })
        // adapter.ts 151-164: resolveHeaders(requestIdentity) runs synchronously in the fetch headers object,
        // right before fetch — the last synchronous point before dispatch.
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (!this.skipExtensions) {
          const registry = this.ctx.get('deepseekLlmApiExtensions') as FakeExtensionRegistry | undefined
          if (registry !== undefined) Object.assign(headers, registry.headers(requestIdentity))
        }
        if (!live.aborted) this.requests.push({ url, body: { ...body, ...fields }, headers: { ...headers } })
        const response = await fetch(url, { method: 'POST', signal: live, body: payload, headers })
        if (!response.ok) {
          const text = await response.text()
          let raw: unknown
          try { raw = JSON.parse(text) } catch { /* HTTP status is authoritative when a gateway does not return JSON. */ }
          // RequestFiles.retry (adapter.ts 172): one more loop on the first rejected attempt.
          if (this.fileRetryOnce && !retried) { retried = true; continue }
          throw providerError(raw, response.status, response.headers)
        }
        // request-extensions.ts 49-58: acceptance failures after 2xx are reported and do not fail the request.
        if (accept !== undefined) { try { await accept() } catch { /* ignored, as in prepareRequestExtensions */ } }
        if (response.body === null) throw new LlmError('DeepSeek Messages returned no response body', 'EMPTY_RESPONSE')
        yield* translateSse(response.body)
        return
      }
    } catch (error) {
      // Account route onRequestError (dsh-llm-deepseek-account/src/index.ts 53-70): QUOTA → ACCOUNT_QUOTA,
      // status kept through `...error.failure`.
      if (error instanceof LlmError && error.code === 'QUOTA') {
        throw new LlmError(error.message, 'ACCOUNT_QUOTA', {
          ...(error.failure.status === undefined ? {} : { status: error.failure.status }),
          cause: error,
        })
      }
      throw error
    }
  }
}

// ============================================================================
// SSE responses
// ============================================================================

function sseResponse(events: readonly Record<string, unknown>[], status = 200): Response {
  const body = events.map(event => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } })
}

const messageStart = (): Record<string, unknown> => ({
  type: 'message_start',
  message: {
    id: 'msg_test_only_double', type: 'message', role: 'assistant', model: 'deepseek-flash',
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
  },
})

/** 200 SSE: one text block with `text`. */
export function messagesText(text = 'double answer'): Response {
  return sseResponse([
    messageStart(),
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ])
}

function defaultErrorType(status: number): string {
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_error'
  if (status === 429) return 'rate_limit_error'
  if (status === 400 || status === 413) return 'invalid_request_error'
  if (status >= 500) return 'api_error'
  return 'error'
}

/** Non-2xx response with `{error:{type,message}}`. */
export function messagesError(status: number, message: string, type?: string): Response {
  return new Response(JSON.stringify({ error: { type: type ?? defaultErrorType(status), message } }), {
    status, headers: { 'content-type': 'application/json' },
  })
}

/** 200 SSE: message_start followed by an in-band `error` event (parseSse throws providerError(event, undefined)). */
export function messagesInBandError(type: string, message: string): Response {
  return sseResponse([
    messageStart(),
    { type: 'error', error: { type, message } },
  ])
}

// ============================================================================
// SSE parsing + translation — DSH/dsh-llm-deepseek/src/sse.ts & translate.ts
// ============================================================================

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new LlmError('DeepSeek Messages expected a JSON object', 'MALFORMED_RESPONSE')
  }
  return value as Record<string, unknown>
}

function asString(value: unknown): string {
  if (typeof value !== 'string') throw new LlmError('DeepSeek Messages expected a string field', 'MALFORMED_RESPONSE')
  return value
}

function malformed(detail: string): never {
  throw new LlmError(`DeepSeek Messages stream: ${detail}`, 'MALFORMED_RESPONSE')
}

function eventIndexOf(event: Record<string, unknown>): number {
  const index = event['index']
  if (!Number.isSafeInteger(index) || (index as number) < 0) return malformed('invalid block index')
  return index as number
}

function updateUsage(usage: TokenUsage, raw: unknown): void {
  const fields = asObject(raw)
  const keys = {
    input_tokens: 'inputTokens', output_tokens: 'outputTokens',
    cache_read_input_tokens: 'cacheReadTokens', cache_creation_input_tokens: 'cacheWriteTokens',
  } as const
  for (const [wire, local] of Object.entries(keys)) {
    const value = fields[wire]
    if (value === undefined) continue
    if (!Number.isSafeInteger(value) || (value as number) < 0) return malformed(`invalid ${wire}`)
    usage[local] = value as number
  }
}

interface SseFrame { readonly event: string | undefined; readonly data: string }

/** Decode complete SSE frames; an unterminated tail is not an event (sse.ts 8-9). */
async function* sseFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<SseFrame> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let finished = false
  const parseFrame = (raw: string): SseFrame | undefined => {
    let event: string | undefined
    let data = ''
    let hasData = false
    for (const line of raw.split(/\r?\n/u)) {
      if (line === '' || line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon === -1 ? line : line.slice(0, colon)
      let value = colon === -1 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'event') event = value
      else if (field === 'data') {
        data = hasData ? `${data}\n${value}` : value
        hasData = true
      }
    }
    return hasData ? { event, data } : undefined
  }
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) { finished = true; break }
      buffer += decoder.decode(value, { stream: true })
      while (true) {
        const match = /\r?\n\r?\n/u.exec(buffer)
        if (match === null) break
        const raw = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        const frame = parseFrame(raw)
        if (frame !== undefined) yield frame
      }
    }
    buffer += decoder.decode()
  } finally {
    if (!finished) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

type BlockContent =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool-call'; id: string; name: string; arguments: string }

interface BlockState { index: number; content: BlockContent; closed: boolean; json: string }

/** parseSse (sse.ts 13-28) + translate (translate.ts 127-193), simplified to the three block types. */
async function* translateSse(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamChunk> {
  const blocks = new Map<number, BlockState>()
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 }
  let started = false
  let reason: Extract<StreamChunk, { type: 'finish' }>['reason'] | undefined
  let refused: LlmError | undefined
  for await (const frame of sseFrames(body)) {
    let raw: unknown
    try { raw = JSON.parse(frame.data) } catch { throw new LlmError('DeepSeek Messages SSE contains invalid JSON', 'MALFORMED_RESPONSE') }
    const event = asObject(raw)
    if (typeof event['type'] !== 'string' || (frame.event !== undefined && frame.event !== event['type'])) {
      throw new LlmError('DeepSeek Messages SSE event type mismatch', 'MALFORMED_RESPONSE')
    }
    // sse.ts 25: in-band error event goes through providerError(event, undefined) — no HTTP status.
    if (event['type'] === 'error') throw providerError(event, undefined)
    if (event['type'] === 'message_start') {
      if (started) return malformed('duplicate message_start')
      updateUsage(usage, asObject(event['message'])['usage'])
      started = true
      continue
    }
    if (!['content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop'].includes(event['type'])) continue
    if (!started) return malformed('event precedes message_start')
    if (event['type'] === 'content_block_start') {
      const wireIndex = eventIndexOf(event)
      if (blocks.has(wireIndex) || reason !== undefined) return malformed('block starts after settlement or repeats an index')
      const native = asObject(event['content_block'])
      let content: BlockContent
      switch (native['type']) {
        case 'text':
          content = { type: 'text', text: asString(native['text']) }
          break
        case 'thinking':
          content = { type: 'reasoning', text: asString(native['thinking']) }
          break
        case 'tool_use': {
          content = { type: 'tool-call', id: asString(native['id']), name: asString(native['name']), arguments: JSON.stringify(asObject(native['input'])) }
          if (content.id.length === 0 || content.name.length === 0) return malformed('empty tool identity')
          break
        }
        default:
          throw new LlmError(`DeepSeek Messages does not support response block ${String(native['type'])}`, 'UNSUPPORTED_CONTENT')
      }
      const block: BlockState = { index: blocks.size, content, closed: false, json: '' }
      blocks.set(wireIndex, block)
      yield { type: 'block-start', index: block.index, blockType: block.content.type }
      if (block.content.type === 'text' || block.content.type === 'reasoning') {
        if (block.content.text.length > 0) {
          yield { type: block.content.type === 'text' ? 'text-delta' : 'reasoning-delta', index: block.index, text: block.content.text }
        }
      } else {
        yield { type: 'tool-call-delta', index: block.index, id: block.content.id as ToolCallId, name: block.content.name, argumentsDelta: '' }
      }
    } else if (event['type'] === 'content_block_delta' || event['type'] === 'content_block_stop') {
      const block = blocks.get(eventIndexOf(event))
      if (block === undefined || block.closed) return malformed('delta/stop without an open block')
      if (event['type'] === 'content_block_delta') {
        const delta = asObject(event['delta'])
        if (delta['type'] === 'text_delta' && block.content.type === 'text') {
          const text = asString(delta['text'])
          block.content.text += text
          yield { type: 'text-delta', index: block.index, text }
        } else if (delta['type'] === 'thinking_delta' && block.content.type === 'reasoning') {
          const text = asString(delta['thinking'])
          block.content.text += text
          yield { type: 'reasoning-delta', index: block.index, text }
        } else if (delta['type'] === 'signature_delta' && block.content.type === 'reasoning') {
          asString(delta['signature'])
        } else if (delta['type'] === 'input_json_delta' && block.content.type === 'tool-call') {
          const argumentsDelta = asString(delta['partial_json'])
          block.json += argumentsDelta
          yield { type: 'tool-call-delta', index: block.index, id: block.content.id as ToolCallId, argumentsDelta }
        } else {
          return malformed(`unsupported delta ${String(delta['type'])} for ${block.content.type}`)
        }
      } else {
        block.closed = true
        if (block.content.type === 'tool-call' && block.json.length > 0) block.content.arguments = block.json
        yield { type: 'block-end', index: block.index, block: { ...block.content } as unknown as ContentBlock }
      }
    } else if (event['type'] === 'message_delta') {
      const delta = asObject(event['delta'])
      if (delta['stop_reason'] === 'refusal') {
        refused = new LlmError('DeepSeek refused to answer under its content safety review', 'CONTENT_REFUSED')
      } else if (delta['stop_reason'] != null) {
        switch (delta['stop_reason']) {
          case 'end_turn': case 'stop_sequence': reason = { kind: 'stop' }; break
          case 'tool_use': reason = { kind: 'tool-calls' }; break
          case 'max_tokens': reason = { kind: 'max-tokens' }; break
          default: return malformed(`unsupported stop reason ${String(delta['stop_reason'])}`)
        }
      }
      if (event['usage'] !== undefined) updateUsage(usage, event['usage'])
    } else {
      usage.totalTokens = usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
      if (refused !== undefined) {
        yield { type: 'usage', usage }
        throw refused
      }
      if (reason === undefined || [...blocks.values()].some(block => !block.closed)) return malformed('message_stop without settled blocks and stop reason')
      if (blocks.size === 0 && reason.kind === 'stop') throw new LlmError('DeepSeek Messages returned no content', 'EMPTY_RESPONSE')
      yield { type: 'usage', usage }
      yield { type: 'finish', reason }
      return
    }
  }
  throw new LlmError('DeepSeek Messages stream ended before message_stop', 'STREAM_CLOSED')
}

// ============================================================================
// wireCounter — offline fetch bookkeeping
// ============================================================================

export interface WireCallRecord {
  readonly url: string
  readonly method: string
  /** Lowercased header names (as the Fetch API exposes them). */
  readonly headers: Readonly<Record<string, string>>
  readonly body: Record<string, unknown>
}

export interface WireCounterOptions {
  /** Answer for POST `${ACCOUNT_URL}/v1/messages`. Default: `messagesText()`. */
  readonly reply?: (call: WireCallRecord, index: number) => Response | Promise<Response>
  /** Other exact URLs the caller allows (e.g. subscription chat endpoints), each with its responder. */
  readonly allow?: Readonly<Record<string, (call: WireCallRecord, index: number) => Response | Promise<Response>>>
}

export interface WireCounter {
  /** Every allowed URL that was actually fetched (an already-aborted signal never reaches here). */
  readonly fetches: string[]
  /** Records for POST `${ACCOUNT_URL}/v1/messages`. */
  readonly messages: WireCallRecord[]
  /** Records for caller-allowed other URLs. */
  readonly others: WireCallRecord[]
  /** Unlisted URLs that were refused (and threw). */
  readonly refused: string[]
  install(allow?: WireCounterOptions['allow']): void
}

/**
 * Replace global fetch with an offline bookkeeper (vi.stubGlobal). Only `${ACCOUNT_URL}/v1/messages` and the
 * URLs in `options.allow` / `install(allow)` are answered; anything else throws. A fetch whose signal is
 * already aborted rejects with the signal's reason before touching the bookkeeping (a real fetch opens no connection).
 */
export function wireCounter(options: WireCounterOptions | ((call: WireCallRecord, index: number) => Response | Promise<Response>) = {}): WireCounter {
  const config: WireCounterOptions = typeof options === 'function' ? { reply: options } : options
  const fetches: string[] = []
  const messages: WireCallRecord[] = []
  const others: WireCallRecord[] = []
  const refused: string[] = []
  return {
    fetches, messages, others, refused,
    install(allow?: WireCounterOptions['allow']): void {
      const allowed: Readonly<Record<string, (call: WireCallRecord, index: number) => Response | Promise<Response>>> = {
        ...(config.allow ?? {}), ...(allow ?? {}),
      }
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        const method = (init?.method ?? 'GET').toUpperCase()
        const signal = init?.signal ?? undefined
        if (signal?.aborted) throw signal.reason ?? new DOMException('This operation was aborted', 'AbortError')
        const isMessages = url === MESSAGES_URL && method === 'POST'
        const otherHandler = allowed[url]
        if (!isMessages && otherHandler === undefined) {
          refused.push(`${method} ${url}`)
          throw new Error(`messages-double: fetch refused ${method} ${url}`)
        }
        let body: Record<string, unknown> = {}
        if (typeof init?.body === 'string' && init.body.length > 0) {
          try { body = JSON.parse(init.body) as Record<string, unknown> } catch { body = {} }
        }
        const record: WireCallRecord = {
          url, method,
          headers: Object.fromEntries(new Headers(init?.headers).entries()),
          body,
        }
        const index = fetches.length
        fetches.push(url)
        if (isMessages) {
          messages.push(record)
          const reply = config.reply ?? (() => messagesText())
          return await reply(record, index)
        }
        others.push(record)
        return await otherHandler!(record, index)
      })
    },
  }
}
