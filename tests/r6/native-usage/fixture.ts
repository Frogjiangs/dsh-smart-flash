/** F03/D04 · isolated fixture for subscription/native.mjs.
 *
 * Everything is in memory. `fetch` is replaced by a scripted responder that refuses any URL it was not
 * given, so a test can never reach a real service; the Host context is a plain object whose credential
 * service hands out obviously fake test tokens and never reads the process environment, a file or an
 * account; the LLM seam refuses to run unless a test scripts it. Nothing here reads DSH configuration,
 * logs or keys, and nothing calls a model. */
import { vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { GO, GO_CHAT, ORIGIN, SNAPSHOT, FLASH, type Profile } from '../../../subscription/native.mjs'

/** Fixed test clock (UTC). Only `Date` is faked: real timers keep AbortSignal.timeout honest. */
export const T0 = Date.UTC(2026, 11, 16, 8, 0, 0)
export const iso = (ms: number): string => new Date(ms).toISOString()
export const HOUR = 3_600_000

export const USAGE_URL = ORIGIN + '/v1/usage'
export const CATALOG_URL = ORIGIN + '/v1/models'
export const BALANCE_URL = 'https://ollama.com/api/balance'

/** Fake credential references and values. They only look like what the Host would hand over. */
export const GO_ENV = 'SF_TEST_GO_REF'
export const OLLAMA_ENV = 'SF_TEST_OLLAMA_REF'
export const GO_TOKEN = 'sf-test-go-token-0001'
export const OLLAMA_TOKEN = 'sf-test-ollama-token-0001'

/** The built-in OpenCode Go provider (no protocol or endpoint override), an alias pinned to the same
 * endpoint, and an Ollama Cloud profile, as DSH settings would describe them (secrets redacted). */
export const GO_PROFILE: Profile = { apiKeyEnv: GO_ENV }
export const GO_ALIAS_PROFILE: Profile = { apiKeyEnv: GO_ENV, api: 'openai-completions', baseURL: GO_CHAT, models: [{ id: 'deepseek-v4.1-flash' }] }
export const OLLAMA_PROFILE: Profile = { apiKeyEnv: OLLAMA_ENV, api: 'openai-completions', baseURL: 'https://ollama.com/v1', models: [{ id: 'deepseek-v4.1-flash:1214' }] }
export const OLLAMA_REF = 'ollama-cloud'
export { GO, GO_CHAT, ORIGIN, SNAPSHOT, FLASH }

export function useClock(now = T0): void {
  vi.useFakeTimers({ now, toFake: ['Date'] })
}

// ── Network ────────────────────────────────────────────────────────────────────────────────────────

export type Call = {
  url: string; method: string; headers: Record<string, string>
  redirect: unknown; cache: unknown; body: unknown; signal: boolean
}
/** A scripted HTTP answer. Each request gets a fresh Response built from it: a cloned Response would tee
 * its body, and cancelling one tee branch waits for the other, which no real fetch result does. */
export class Answer {
  constructor(readonly body: string, readonly status = 200, readonly headers: Record<string, string> = {}) {}
  response(): Response {
    return new Response(this.body, { status: this.status, headers: this.headers })
  }
}
export type Reply = Answer | Error | ((call: Call, signal: AbortSignal | undefined) => Response | Promise<Response>)

export const json = (value: unknown, status = 200): Answer =>
  new Answer(JSON.stringify(value) ?? '', status, { 'content-type': 'application/json' })
export const text = (body: string, status = 200, headers: Record<string, string> = {}): Answer =>
  new Answer(body, status, headers)

/** A scripted fetch. Each URL answers from its queue (the last reply repeats); any other URL is refused
 * and recorded in `denied`, so an unexpected probe fails the test instead of leaving the machine. */
export function network(routes: Record<string, Reply | Reply[]> = {}) {
  const queues = new Map<string, Reply[]>(Object.entries(routes).map(([url, r]) => [url, Array.isArray(r) ? [...r] : [r]]))
  const calls: Call[] = []
  const denied: string[] = []
  const bodies: Response[] = []
  const fake = async (input: unknown, init: RequestInit = {}): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String((input as Request)?.url)
    const headers: Record<string, string> = {}
    new Headers(init.headers).forEach((v, k) => { headers[k] = v })
    const call: Call = {
      url, method: (init.method ?? 'GET').toUpperCase(), headers, redirect: init.redirect,
      cache: init.cache, body: init.body, signal: !!init.signal,
    }
    calls.push(call)
    init.signal?.throwIfAborted()
    const queue = queues.get(url)
    if (!queue?.length) {
      denied.push(url)
      throw Error('UNEXPECTED_NETWORK_REQUEST')
    }
    const reply = queue.length > 1 ? queue.shift()! : queue[0]!
    if (reply instanceof Error) throw reply
    const res = typeof reply === 'function' ? await reply(call, init.signal ?? undefined) : reply.response()
    bodies.push(res)
    return res
  }
  vi.stubGlobal('fetch', fake)
  return {
    calls, denied, bodies,
    urls: () => calls.map(c => c.url),
    /** Every header value any request carried, for secret scans. */
    sent: () => JSON.stringify(calls),
  }
}

// ── Host ───────────────────────────────────────────────────────────────────────────────────────────

export type Resolved = { value: unknown; source?: string } | undefined
export type StreamRequest = { messages: { role: string; content: { type: string; text: string }[] }[]; sessionId: string; signal: AbortSignal; [k: string]: unknown }
export type LlmScript = {
  config?: Record<string, unknown>
  chunks?: unknown[] | ((request: StreamRequest) => unknown[])
  /** Runs once per stream, e.g. to emulate the check script's request-headers hook. */
  onStream?: () => void
}

/** A Host context with only what native.mjs touches: `credentials.resolve` and `llm.prepareCall`. */
export function host(values: Record<string, Resolved> = { [GO_ENV]: { value: GO_TOKEN }, [OLLAMA_ENV]: { value: OLLAMA_TOKEN } }, llm?: LlmScript) {
  const resolved: unknown[] = []
  const prepared: unknown[] = []
  const streams: unknown[] = []
  const ctx = {
    credentials: {
      resolve: async (ref: unknown): Promise<Resolved> => {
        resolved.push(ref)
        return typeof ref === 'string' && Object.hasOwn(values, ref) ? values[ref] : undefined
      },
    },
    llm: {
      prepareCall: async (requested: Record<string, unknown>, _signal: AbortSignal, shape?: (c: Record<string, unknown>, meta: unknown) => Record<string, unknown>) => {
        prepared.push(requested)
        if (!llm) throw Error('NO_INFERENCE_IN_THIS_TEST')
        let config = { ...requested, ...llm.config }
        if (shape) config = shape(config, { reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } })
        return {
          config,
          stream: async function* (request: StreamRequest) {
            streams.push(request)
            llm.onStream?.()
            const chunks = typeof llm.chunks === 'function' ? llm.chunks(request) : llm.chunks ?? []
            for (const chunk of chunks) yield chunk
          },
        }
      },
    },
  }
  return { ctx: ctx as unknown as Context, resolved, prepared, streams }
}

// ── Readings ───────────────────────────────────────────────────────────────────────────────────────

export type Window = { percent?: unknown; status?: unknown; resetsAt?: unknown; [k: string]: unknown }
export const window = (percent: unknown, inMs = HOUR, status: unknown = 'ok'): Window =>
  ({ percent, status, resetsAt: iso(T0 + inMs) })
/** A healthy Go reading at T0: all three windows open and well under the limit. */
export function goUsage(over: Partial<Record<'rolling' | 'weekly' | 'monthly', unknown>> = {}, extra: Record<string, unknown> = {}) {
  return {
    usage: {
      rolling: window(12, 2 * HOUR), weekly: window(30, 50 * HOUR), monthly: window(41, 300 * HOUR),
      ...over,
    },
    ...extra,
  }
}
export const catalog = (canonical: string = SNAPSHOT) => ({ object: 'list', data: [{ id: 'other-model', canonical_id: 'x/other' }, { id: FLASH, canonical_id: canonical }] })
/** The two Go answers a subscriptionStatus call reads, in order. */
export const goRoutes = (usage: unknown = goUsage(), models: unknown = catalog()): Record<string, Reply> => ({
  [CATALOG_URL]: models instanceof Answer ? models : json(models),
  [USAGE_URL]: usage instanceof Answer ? usage : json(usage),
})
export const ollamaRoutes = (balance: unknown): Record<string, Reply> => ({
  [BALANCE_URL]: balance instanceof Answer ? balance : json(balance),
})

/** Error code a rejection carries, or the error name for non-coded failures. */
export async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
    return 'RESOLVED'
  } catch (error) {
    const e = error as Error
    return /^[A-Z0-9_]{2,72}$/.test(e?.message ?? '') ? e.message : `${e?.name}: ${e?.message}`
  }
}
