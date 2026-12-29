import { asObject } from './files.ts'
import { refusal } from './gateway-refusal.ts'
import type { Event, FinishReason, GatewayWire, Usage } from './harness/harness-port.js'
import { createSseParser } from './harness/sse.mjs'

function malformed(): never { throw Error('INVALID_UPSTREAM_STREAM') }
function count(n: unknown) {
  if (n == null) return
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) malformed()
  return n
}

type Counts = { prompt?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number }
/** Usage is optional. Turning a complete answer into a 502 for bad counters can cause an SDK to send it again. */
const amount = (...values: unknown[]) => values.find((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
const cached = (c: Counts) => (c.cacheRead ?? 0) + (c.cacheWrite ?? 0)

/** Usage may come in several frames, each with only some of the counts. `seen` has those of this answer so far. */
function usageOf(raw: Record<string, unknown>, seen: Counts): Usage {
  const details = asObject(raw.prompt_tokens_details)
  const prompt = amount(raw.prompt_tokens) ?? seen.prompt, output = amount(raw.completion_tokens) ?? seen.output
  // Kimi has its hits at the top level. The order is that of DSH's own parser.
  const cacheRead = amount(details?.cached_tokens, raw.prompt_cache_hit_tokens, raw.cache_read_input_tokens, raw.cached_tokens) ?? seen.cacheRead
  const cacheWrite = amount(details?.cache_write_tokens, raw.cache_creation_input_tokens) ?? seen.cacheWrite
  const reasoning = amount(asObject(raw.completion_tokens_details)?.reasoning_tokens) ?? seen.reasoning
  // Parts above their total are not reported. A total below the parts already passed on does not replace the earlier one.
  if (prompt === undefined || cached({ cacheRead, cacheWrite }) <= prompt) Object.assign(seen, { prompt, cacheRead, cacheWrite })
  else if (cached(seen) <= prompt) seen.prompt = prompt
  if (output === undefined || (reasoning ?? 0) <= output) Object.assign(seen, { output, reasoning })
  else if ((seen.reasoning ?? 0) <= output) seen.output = output
  const input = seen.prompt === undefined ? undefined : seen.prompt - cached(seen)
  return { ...(input !== undefined && { input }), ...(seen.output !== undefined && { output: seen.output }),
    ...(seen.cacheRead !== undefined && { cacheRead: seen.cacheRead }), ...(seen.cacheWrite !== undefined && { cacheWrite: seen.cacheWrite }),
    ...(seen.reasoning !== undefined && { reasoning: seen.reasoning }) }
}

const reasons = new Map<string, FinishReason>([['stop', 'stop'], ['length', 'length'], ['tool_calls', 'tool'], ['content_filter', 'filter']])
const trailerFields = new Set(['id', 'model', 'object', 'created', 'service_tier', 'system_fingerprint', 'usage', 'choices'])
function emptyUsageTrailer(data: Record<string, unknown>): boolean {
  if (!Object.hasOwn(data, 'usage') || !Object.keys(data).every(key => trailerFields.has(key))) return false
  if (data.choices == null) return true
  if (!Array.isArray(data.choices) || data.choices.length !== 1) return false
  const choice = asObject(data.choices[0]), delta = asObject(choice?.delta)
  return !!choice && (choice.index === undefined || choice.index === 0) && choice.finish_reason == null &&
    !!delta && !Object.keys(delta).length && Object.keys(choice).every(k => ['index', 'delta', 'finish_reason', 'logprobs'].includes(k))
}
function jsonObject(raw: string) {
  try { return asObject(JSON.parse(raw)) } catch { return undefined }
}

/** Upstream uses a single Chat choice. Tool indexes are independent of the output block indexes. */
export async function* chatEvents(bytes: AsyncIterable<Uint8Array>, wire: GatewayWire, requestId: string): AsyncGenerator<Event> {
  const parser = createSseParser(), decoder = new TextDecoder('utf-8', { fatal: true })
  const calls = new Map<number, { index: number; id: string; name: string; args: string }>(), ids = new Set<string>(), counts: Counts = {}
  let reason: FinishReason | undefined, done = false, next = 0
  let active: { index: number; kind: 'text' | 'reasoning' | 'refusal' } | undefined
  yield { kind: 'start', id: (wire === 'responses' ? 'resp_' : wire === 'messages' ? 'msg_' : 'chatcmpl-') + requestId }
  for await (const chunk of bytes) {
    for (const frame of parser.push(decoder.decode(chunk, { stream: true }))) {
      if (frame.heartbeat) continue
      const raw = frame.data.trim()
      if (!raw) continue
      if (done) malformed()
      if (raw === '[DONE]') { done = true; continue }
      const data = jsonObject(raw)
      // Some providers answer 200 first and refuse inside the stream.
      if (data?.error) {
        const error = refusal(400, raw)
        if (error.code === 'CONTEXT_TOO_LONG') throw error
      }
      const usage = asObject(data?.usage)
      // A trailer with nothing except an unavailable usage field cannot change a completed answer.
      // The final DONE marker and the rest of the stream are still checked.
      if (reason && data && !usage && emptyUsageTrailer(data)) continue
      const choices = data?.choices == null ? undefined : data.choices
      if (!data || data.error || (choices === undefined ? !usage : !Array.isArray(choices) || choices.length > 1)) malformed()
      if (Array.isArray(choices) && choices.length) {
        const choice = choices[0], delta = asObject(choice?.delta)
        if (!delta || (choice.index !== undefined && choice.index !== 0) || delta.function_call) malformed()
        if (reason && (!usage || (choice.finish_reason != null && choice.finish_reason !== '')
          || (delta.content != null && delta.content !== '') || (delta.reasoning_content != null && delta.reasoning_content !== '')
          || (delta.reasoning != null && delta.reasoning !== '') || (delta.refusal != null && delta.refusal !== '')
          || delta.tool_calls != null)) malformed()
        for (const [kind, part] of [['reasoning', delta.reasoning_content ?? delta.reasoning],
          ['text', delta.content], ['refusal', delta.refusal]] as const) {
          if (part == null || part === '') continue
          if (typeof part !== 'string') malformed()
          const field = kind === 'reasoning' ? 'thinking' : 'text'
          if (active?.kind !== kind) {
            if (active) yield { kind: 'close', index: active.index }
            active = { index: next++, kind }
            const value = field === 'thinking' && wire === 'responses' ? { summary: [] } : ''
            yield { kind: 'open', index: active.index, block: { kind, value } }
          }
          yield { kind: 'delta', index: active.index, field, data: part }
        }
        if (delta.tool_calls != null) {
          if (!Array.isArray(delta.tool_calls)) malformed()
          if (active) { yield { kind: 'close', index: active.index }; active = undefined }
          for (const tc of delta.tool_calls) {
            const id = tc?.id, name = tc?.function?.name, slot = count(tc?.index)
            if (slot === undefined || (tc.type !== undefined && tc.type !== 'function')) malformed()
            let call = calls.get(slot)
            if (!call) {
              if (typeof id !== 'string' || !id.trim() || ids.has(id) || typeof name !== 'string' || !name.trim()) malformed()
              ids.add(id)
              calls.set(slot, call = { index: next++, id, name, args: '' })
              yield { kind: 'open', index: call.index, block: { kind: 'call', id, name, value: '' } }
            }
            if ((id != null && id !== call.id) || (name != null && name !== call.name)) malformed()
            const args = tc.function?.arguments ?? ''
            if (typeof args !== 'string') malformed()
            call.args += args
            if (args) yield { kind: 'delta', index: call.index, field: 'args', data: args }
          }
        }
        if (choice.finish_reason != null && choice.finish_reason !== '') {
          reason = reasons.get(choice.finish_reason)
          if (!reason || (reason === 'tool' && !calls.size)) malformed()
          if (active) { yield { kind: 'close', index: active.index }; active = undefined }
          for (const call of calls.values()) {
            if (reason !== 'length' && !call.args.trim()) {
              call.args = '{}'
              yield { kind: 'delta', index: call.index, field: 'args', data: '{}' }
            }
            if (jsonObject(call.args)) yield { kind: 'close', index: call.index }
            else if (reason !== 'length') malformed()
          }
        }
      }
      if (usage) {
        const known = usageOf(usage, counts)
        if (Object.keys(known).length) yield { kind: 'usage', usage: known }
      }
    }
  }
  decoder.decode()
  if (parser.flush().length || parser.hasPending || !done || !reason) malformed()
  yield { kind: 'finish', reason }
}
