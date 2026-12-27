import { createHook } from 'node:async_hooks'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getCallSites } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import * as Flash from '../../../subscription/index.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { LOG_DIR, sessionTag } from '../../../subscription/run-log.ts'
import { DEFAULT_WARM_INTERVAL_MS } from '../../../subscription/session-warmer.ts'
// @ts-expect-error plain ESM script without types
import { readRows, render, summarize } from '../../../scripts/log-summary.mjs'
import { sse } from '../history/fixture.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'

const PROMPT = 'RUNLOG-PROMPT-MARKER please answer'
const ANSWER = 'RUNLOG-ANSWER-MARKER'

async function send(ctx: Context, id: string, text = PROMPT, purpose?: 'compaction') {
  const call = await ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
  const chunks: StreamChunk[] = []
  for await (const chunk of call.stream({
    ...call.config,
    sessionId: SessionId(id),
    purpose,
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
  })) chunks.push(chunk)
  return chunks.at(-1)
}

const logDir = (home: string) => join(home, 'state', 'smart-flash-subscriptions', LOG_DIR)
const readLog = (home: string) => {
  const dir = logDir(home)
  if (!existsSync(dir)) return { names: [] as string[], text: '', rows: [] as Record<string, unknown>[] }
  const names = readdirSync(dir)
  const text = names.map(n => readFileSync(join(dir, n), 'utf8')).join('')
  return { names, text, rows: text.split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>) }
}

it('logs each request step under the state directory: line, times and tokens, never the conversation, a key, a URL or a path', async () => {
  const live = new Map<number, { _destroyed?: boolean }>()
  const hook = createHook({
    init(id, type, _trigger, resource) {
      if (type !== 'Timeout') return
      if (getCallSites(32).some(f => (f.scriptName ?? '').replace(/\\/g, '/').includes('/subscription/run-log.ts'))) {
        live.set(id, resource as { _destroyed?: boolean })
      }
    },
    destroy(id) { live.delete(id) },
  }).enable()
  const host = await hostFixture(async ({ body }) => textReply(body.model, ANSWER))
  try {
    const fork = await host.ctx.plugin(Flash)
    const sid = 'runlog-host-session-0001'
    await host.create(sid)
    expect(await send(host.ctx, sid)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    const service = host.ctx.get('smartFlashSubscriptions')!
    service.pick(sid, 'ollama')
    await fork.dispose()
    await new Promise(r => setImmediate(r))
    // Unloading leaves no timer of the log behind, and the last lines are on the disk.
    expect([...live.values()].filter(t => !t._destroyed)).toEqual([])
    const { names, text, rows } = readLog(host.home)
    expect(names).toHaveLength(1)
    expect(names[0]).toMatch(/^run-\d{4}-\d{2}-\d{2}\.jsonl$/)
    expect(rows[0]).toMatchObject({ k: 'start' })
    expect(rows.at(-1)).toMatchObject({ k: 'stop' })
    const req = rows.filter(r => r.k === 'req')
    expect(req).toHaveLength(1)
    expect(req[0]).toMatchObject({ s: sessionTag(sid), who: 'user', res: 'ok', route: expect.any(String), ep: expect.any(String) })
    expect(req[0]!.ttftMs).toEqual(expect.any(Number))
    expect(req[0]!.totalMs).toEqual(expect.any(Number))
    expect(req[0]!.waitMs).toEqual(expect.any(Number))
    expect(req[0]!.in).toBe(12)
    expect(req[0]!.out).toBe(3)
    expect(req[0]).not.toHaveProperty('off')
    expect(rows.filter(r => r.k === 'cmd')).toEqual([expect.objectContaining({ name: 'pick', v: 'ollama', s: sessionTag(sid) })])
    for (const leak of [sid, 'RUNLOG-PROMPT', 'RUNLOG-ANSWER', 'a10-offline-test', 'https://', 'opencode.ai', 'ollama.com', host.home,
      JSON.stringify(host.home).slice(1, -1), 'A10_FIXTURE']) expect(text).not.toContain(leak)
    for (const line of text.split('\n').filter(Boolean)) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(2048)
  } finally {
    hook.disable()
    await host.close()
  }
})

it('keeps scheduled cache warming separate from chat and compaction in the on-disk log and summary', async () => {
  const sid = 'runlog-warm-session-0001'
  const host = await hostFixture(({ body }, i) => i === 3 ? textReply(body.model, ANSWER) : sse(body.model, [
    { delta: { role: 'assistant', content: i === 0 ? ANSWER : 'WARM-ANSWER-MARKER' } }, { delta: {}, finish: 'stop' },
  ], i === 0 ? { prompt: 16_000, cached: 4_000, completion: 7 } : { prompt: 20_000, cached: i === 1 ? 18_000 : 0, completion: 1 }))
  try {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const fork = await host.ctx.plugin(Flash)
    await host.create(sid)
    expect(await send(host.ctx, sid, PROMPT.repeat(128))).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(host.requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect(host.requests).toHaveLength(2)
    expect(host.prepared[1]).toMatchObject({ sessionId: sid, maxTokens: 1 })
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect(host.requests).toHaveLength(3)
    const warm = host.ctx.get('smartFlashSubscriptions')!.view(sid).keepWarm
    expect.soft(warm?.usage).toMatchObject({ samples: 2, cacheSamples: 1, input: 40_000, cacheRead: 18_000, output: 2 })
    expect(await send(host.ctx, sid, PROMPT, 'compaction')).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    await fork.dispose()

    const { text, rows } = readLog(host.home)
    const req = rows.filter(r => r.k === 'req')
    expect(req).toMatchObject([
      { s: sessionTag(sid), res: 'ok', in: 16_000, cr: 4_000, out: 7 },
      { s: sessionTag(sid), res: 'ok', aux: 1, purpose: 'cache-warm', in: 20_000, cr: 18_000, out: 1 },
      { s: sessionTag(sid), res: 'ok', aux: 1, purpose: 'cache-warm', in: 20_000, out: 1 },
      { s: sessionTag(sid), res: 'ok', aux: 1, purpose: 'other', in: 12, out: 3 },
    ])
    expect(req[0]).not.toHaveProperty('purpose')
    expect(req[2]).not.toHaveProperty('cr')
    const summary = summarize(readRows(logDir(host.home)))
    expect(summary).toMatchObject({
      requests: 1, ok: 1, auxiliary: 3, unknownAuxiliary: 0,
      accounts: [{ ok: 1, inputTokens: 16_000, cacheReadTokens: 4_000, outputTokens: 7, cacheHit: 0.25 }],
      cacheWarm: { requests: 2, ok: 2, inputTokens: 40_000, cacheReadTokens: 18_000, outputTokens: 2,
        missingSamples: 0, cacheHitSamples: 1, cacheHit: 0.45, lowerBound: true },
    })
    const output = text + JSON.stringify(summary) + render(summary)
    for (const marker of [sid, 'RUNLOG-PROMPT', ANSWER, 'WARM-ANSWER-MARKER', 'a10-offline-test', 'A10_FIXTURE']) {
      expect(output.includes(marker)).toBe(false)
    }
  } finally {
    vi.useRealTimers()
    await host.close()
  }
})
