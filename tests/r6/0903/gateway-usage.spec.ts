import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { chatEvents } from '../../../subscription/gateway-events.ts'
import { aggregateMessagesResponse } from '../../../subscription/harness/anthropic-messages.mjs'
import { mergeUsage } from '../../../subscription/harness/codec-shared.mjs'
import { aggregateGeminiResponse } from '../../../subscription/harness/gemini-generate.mjs'
import type { Event, Usage } from '../../../subscription/harness/harness-port.js'
import { aggregateChatCompletion } from '../../../subscription/harness/openai-chat.mjs'
import { aggregateResponsesResponse } from '../../../subscription/harness/openai-responses.mjs'
import { openPoolStore } from '../../../subscription/harness/pool-store.mjs'
import { frame, model, ownerFixture } from '../0617/owner/fixture.ts'

const wires = ['chat', 'responses', 'messages', 'gemini'] as const
type Raw = Record<string, unknown>
const usageFrame = (usage: Raw) => 'data: ' + JSON.stringify({ choices: [], usage }) + '\n\n'
const end = 'data: [DONE]\n\n'
const answer = (...usages: Raw[]) => frame({ content: '好' }) + frame({}, 'stop') + usages.map(usageFrame).join('') + end

async function read(raw: string, wire: typeof wires[number] = 'chat', size = Infinity) {
  const bytes = Buffer.from(raw), events: Event[] = []
  async function* chunks() { for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, Math.min(bytes.length, i + size)) }
  for await (const event of chatEvents(chunks(), wire, 'req')) events.push(event)
  return events
}
/** What the ledger keeps. The engine lays each usage event over the one before (gateway-engine.ts). */
const ledger = (events: Event[]) => events.reduce<Usage | undefined>((sum, e) => e.kind === 'usage' ? { ...sum, ...e.usage } : sum, undefined)

const p = { prompt_tokens: 1000, completion_tokens: 50 }
const hit = { input: 200, output: 50, cacheRead: 800 }
const details = (cached_tokens: unknown, more: Raw = {}) => ({ prompt_tokens_details: { cached_tokens, ...more } })

/** Name, usage frames in order, what is recorded. The Kimi form is the one DSH's own parser documents (pi-ai, openai-completions.js). */
const reported: [string, Raw[], Usage][] = [
  ['Kimi: hits at the top level', [{ ...p, cached_tokens: 800 }], hit],
  ['Kimi: no hit', [{ ...p, cached_tokens: 0 }], { input: 1000, output: 50, cacheRead: 0 }],
  ['Kimi: everything hit', [{ ...p, cached_tokens: 1000 }], { input: 0, output: 50, cacheRead: 1000 }],
  ['OpenAI', [{ ...p, ...details(800) }], hit],
  ['DeepSeek', [{ ...p, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200 }], hit],
  ['a write beside the hits', [{ ...p, ...details(700, { cache_write_tokens: 100 }) }], { input: 200, output: 50, cacheRead: 700, cacheWrite: 100 }],
  ['reasoning is part of the output', [{ ...p, cached_tokens: 800, completion_tokens_details: { reasoning_tokens: 20 } }], { ...hit, reasoning: 20 }],
  ['no cache field is not a zero', [p], { input: 1000, output: 50 }],
  ['null is not a zero', [{ ...p, ...details(null), cached_tokens: null }], { input: 1000, output: 50 }],
  ['zero tokens', [{ prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 }], { input: 0, output: 0, cacheRead: 0 }],
  ['hits without a prompt', [{ completion_tokens: 50, cached_tokens: 800 }], { output: 50, cacheRead: 800 }],
  ['the same hits in every form count once', [{ ...p, ...details(800), prompt_cache_hit_tokens: 800, cache_read_input_tokens: 800, cached_tokens: 800 }], hit],
  ['forms that disagree: the nested one wins, as in DSH', [{ ...p, ...details(800), cached_tokens: 300 }], hit],
  ['a nested zero also wins', [{ ...p, ...details(0), cached_tokens: 800 }], { input: 1000, output: 50, cacheRead: 0 }],
  ['an empty nested object does not hide the top level', [{ ...p, prompt_tokens_details: {}, cached_tokens: 800 }], hit],
]
const across: [string, Raw[], Usage][] = [
  ['the same frame twice', [{ ...p, cached_tokens: 800 }, { ...p, cached_tokens: 800 }], hit],
  ['running totals', [{ prompt_tokens: 1000, completion_tokens: 1, cached_tokens: 800 }, { ...p, cached_tokens: 800 }], hit],
  ['a last frame without the top-level hits', [{ prompt_tokens: 1000, completion_tokens: 1, cached_tokens: 800 }, p], hit],
  ['a last frame without the nested hits', [{ prompt_tokens: 1000, completion_tokens: 1, ...details(800) }, p], hit],
  ['hits only in the last frame', [{ prompt_tokens: 1000, completion_tokens: 1 }, { completion_tokens: 50, cached_tokens: 800 }], hit],
  ['nested, then top level', [{ prompt_tokens: 1000, completion_tokens: 1, ...details(800) }, { ...p, cached_tokens: 800 }], hit],
  ['the last count wins', [{ prompt_tokens: 1000, cached_tokens: 100 }, { ...p, cached_tokens: 800 }], hit],
]
/** The answer is complete by then. Failing it would make a tool ask, and spend, again. */
const odd: [string, Raw[], Usage][] = [
  ...[-1, 1.5, '800', 1e300, true, {}].map((n): [string, Raw[], Usage] =>
    ['top-level hits of ' + JSON.stringify(n), [{ ...p, cached_tokens: n }], { input: 1000, output: 50 }]),
  ['more top-level hits than prompt', [{ ...p, cached_tokens: 1001 }], { input: 1000, output: 50 }],
  ['more nested hits than prompt', [{ ...p, ...details(1001) }], { input: 1000, output: 50 }],
  ['nested hits that are no number', [{ ...p, ...details('800') }], { input: 1000, output: 50 }],
  ['hits and writes above the prompt', [{ ...p, ...details(null, { cache_write_tokens: 300 }), cached_tokens: 800 }], { input: 1000, output: 50 }],
  ['a negative prompt', [{ prompt_tokens: -1, completion_tokens: 50, cached_tokens: 800 }], { output: 50, cacheRead: 800 }],
  ['a negative output', [{ prompt_tokens: 1000, completion_tokens: -1, cached_tokens: 800 }], { input: 200, cacheRead: 800 }],
  ['more reasoning than output', [{ ...p, cached_tokens: 800, completion_tokens_details: { reasoning_tokens: 51 } }], hit],
  ['a later prompt below the hits', [{ ...p, cached_tokens: 800 }, { prompt_tokens: 500, completion_tokens: 50 }], hit],
  ['a later output below the reasoning', [{ ...p, completion_tokens_details: { reasoning_tokens: 40 } }, { completion_tokens: 10 }], { input: 1000, output: 50, reasoning: 40 }],
  ['later hits above the prompt', [{ ...p, cached_tokens: 800 }, { cached_tokens: 1200 }], hit],
]

describe('usage of a Chat upstream', () => {
  it.each([...reported, ...across, ...odd])('%s', async (_, usages, want) => {
    const events = await read(answer(...usages))
    expect(events.at(-1)).toEqual({ kind: 'finish', reason: 'stop' })
    expect(ledger(events)).toEqual(want)
    // The encoders merge on their own. They must not end up with other numbers than the ledger.
    expect(events.reduce<Usage>((sum, e) => e.kind === 'usage' ? mergeUsage(sum, e.usage) : sum, {})).toEqual(want)
  })

  it.each([...reported, ...across])('totals add up on all four wires: %s', async (_, usages, { input, output, cacheRead, cacheWrite, reasoning }) => {
    const [chat, responses, messages, gemini] = await Promise.all(wires.map(wire => read(answer(...usages), wire)))
    const prompt = input === undefined ? undefined : input + (cacheRead ?? 0) + (cacheWrite ?? 0)
    const all = prompt === undefined || output === undefined ? undefined : prompt + output
    const c = aggregateChatCompletion(chat!, { model }).usage as any
    expect([c.prompt_tokens, c.completion_tokens, c.total_tokens, c.prompt_tokens_details?.cached_tokens, c.completion_tokens_details?.reasoning_tokens])
      .toEqual([prompt, output, all, cacheRead, reasoning])
    const r = aggregateResponsesResponse(responses!, { model }).usage as any
    // This format has no way to leave a detail out, so there a missing count reads 0.
    expect([r.input_tokens, r.output_tokens, r.total_tokens, r.input_tokens_details?.cached_tokens, r.output_tokens_details?.reasoning_tokens])
      .toEqual([prompt, output, all, cacheRead ?? 0, reasoning ?? 0])
    const m = aggregateMessagesResponse(messages!, { model }).usage as any
    expect([m.input_tokens, m.output_tokens, m.cache_read_input_tokens, m.cache_creation_input_tokens]).toEqual([input ?? 0, output, cacheRead, cacheWrite])
    const g = aggregateGeminiResponse(gemini!).usageMetadata as any
    expect([g.promptTokenCount, (g.candidatesTokenCount ?? 0) + (g.thoughtsTokenCount ?? 0), g.totalTokenCount, g.cachedContentTokenCount, g.thoughtsTokenCount])
      .toEqual([prompt, output, all, cacheRead, reasoning])
  })

  it('reads the same from any split of the bytes, and from usage in the frame that ends the answer', async () => {
    const usage = { ...p, cached_tokens: 800 }, whole = answer(usage)
    for (const size of [1, 2, 3, 7, 64]) expect(ledger(await read(whole, 'chat', size)), 'size ' + size).toEqual(hit)
    const last = JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })
    expect(ledger(await read(frame({ content: '好' }) + `data: ${last}\n\n` + end))).toEqual(hit)
  })

  it.each([null, 'unavailable', [], { prompt_tokens: -1, completion_tokens: 'unknown' }].map(usage => [usage] as const))('ignores unusable usage-only trailers after a complete answer (%j)', async usage => {
    const trailer = 'data: ' + JSON.stringify({ usage }) + '\n\n'
    const reply = frame({ content: 'done' }) + frame({}, 'stop') + trailer
    const events = await read(reply + end)
    expect(events.at(-1)).toEqual({ kind: 'finish', reason: 'stop' })
    expect(ledger(events)).toBeUndefined()
    expect(aggregateChatCompletion(events, { model }).usage).toBeUndefined()
    await expect(read(reply)).rejects.toThrow('INVALID_UPSTREAM_STREAM')
    await expect(read(frame({ content: 'part' }) + trailer + end)).rejects.toThrow('INVALID_UPSTREAM_STREAM')
  })
  it('rejects extra content, error events and invalid choices after a stop, even alongside usage data', async () => {
    for (const raw of [
      { usage: null, delta: { content: 'extra' } }, { usage: {}, error: { message: 'bad' } }, { usage: {}, choices: 'bad' },
      { id: 'msg', usage: null, choices: [{ delta: { content: 'more' } }] },
      { id: 'msg', usage: null, choices: [{ index: 1, delta: {} }] },
      { id: 'msg', usage: null, choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]) {
      await expect(read(frame({ content: 'done' }) + frame({}, 'stop') + 'data: ' + JSON.stringify(raw) + '\n\n' + end)).rejects.toThrow()
    }
  })
  it.each([undefined, [], [{ index: 0, delta: {}, finish_reason: null }]].map(choices => [choices] as const))('accepts a null usage trailer with metadata and empty choices (%j)', async choices => {
    const meta = { id: 'msg', model, object: 'chat.completion.chunk', created: 10, system_fingerprint: null, choices, usage: null }
    const text = frame({ content: 'ok' }) + frame({}, 'stop') + 'data: ' + JSON.stringify(meta) + '\n\n'
    const events = await read(text + end)
    expect(events.at(-1)).toEqual({ kind: 'finish', reason: 'stop' })
    expect(ledger(events)).toBeUndefined()
    await expect(read(text)).rejects.toThrow('INVALID_UPSTREAM_STREAM')
  })
  it('reports nothing when the provider reports nothing, and still fails a stream that was cut', async () => {
    const silent = await read(answer())
    expect(ledger(silent)).toBeUndefined()
    expect(aggregateChatCompletion(silent, { model }).usage).toBeUndefined()
    await expect(read(frame({ content: '好' }) + usageFrame({ ...p, cached_tokens: 800 }))).rejects.toThrow('INVALID_UPSTREAM_STREAM')
  })
})

describe('through the real gateway', () => {
  const paths = [
    ['hermes', 'openai-chat', '/v1/chat/completions', {}],
    ['codex-cli', 'openai-responses', '/v1/responses', { input: 'question' }],
    ['claude-code', 'anthropic-messages', '/v1/messages', { max_tokens: 100, messages: [{ role: 'user', content: 'question' }] }],
    ['gemini-cli', 'gemini-generate', `/v1beta/models/${model}:generateContent`, { model: undefined, contents: [{ role: 'user', parts: [{ text: 'question' }] }] }],
  ] as const
  it.each(paths)('%s: one send, one answer and one ledger entry, however odd the usage', async (tool, wire, path, body) => {
    const sent: string[] = [], replies = [[{ ...p, cached_tokens: 800 }], [{ ...p, cached_tokens: 5000 }], [{ ...p, ...details(5000) }], [{ ...p, ...details(800) }, p]]
    let next = 0
    const f = await ownerFixture({ transport: async function* (_, row, admit) {
      if (!admit()) throw Object.assign(Error('denied'), { status: 503 })
      sent.push(row.ep.id)
      yield Buffer.from(answer(...replies[next++]!))
    } })
    try {
      const { token } = await f.issue(tool, wire), status: number[] = [], bodies: string[] = []
      for (const _ of replies) {
        const res = await f.post(token, body, path)
        status.push(res.status)
        bodies.push(await res.text())
      }
      expect(status).toEqual([200, 200, 200, 200])
      for (const text of bodies) expect(text).toContain('好')
      // Neither another try nor another account. `official` is the metered one.
      expect(sent).toHaveLength(replies.length)
      expect(sent).not.toContain('official')
      await f.owner.stop()
      const db = openPoolStore(join(f.root, 'gateway', 'pool.sqlite'))
      try { expect(db.getUsageTotals()).toMatchObject({ count: 4, input: 200 + 1000 + 1000 + 200, output: 200, cacheRead: 1600 }) } finally { db.close() }
    } finally { await f.close() }
  })
})
