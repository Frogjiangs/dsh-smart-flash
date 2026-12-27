/** atk-a · 轴3：点停止（中途 abort）——日志接线不拖慢停止；排队中停止也一样；停完卸载 0 个 run-log 定时器。 */
import { createHook } from 'node:async_hooks'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getCallSites } from 'node:util'
import { afterEach, expect, it } from 'vitest'
import { stopwatch } from '../clock.ts'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as Flash from '../../../subscription/index.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { LOG_DIR } from '../../../subscription/run-log.ts'
import { hostFixture } from '../service/host-fixture.ts'

const open: Array<{ close(): Promise<unknown> }> = []
afterEach(async () => { for (const h of open.splice(0)) await h.close() })

/** An upstream that sends one chunk and then never ends until the request is aborted. */
function hanging(model: string, signal?: AbortSignal | null): Response {
  const enc = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode(`data: ${JSON.stringify({ id: 'h', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }] })}\n\n`))
      signal?.addEventListener('abort', () => { try { c.error(new DOMException('aborted', 'AbortError')) } catch { /* closed */ } })
    },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

async function stopAfter(ctx: Context, id: string, ms: number) {
  const call = await ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), ms)
  const t0 = performance.now()
  let took: (() => number) | undefined
  ac.signal.addEventListener('abort', () => { took = stopwatch() })
  try {
    for await (const _ of call.stream({ ...call.config, sessionId: SessionId(id), signal: ac.signal, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) { /* drain */ }
  } catch { /* aborted */ } finally { clearTimeout(t) }
  return { stopMs: took?.() ?? -1, totalMs: performance.now() - t0 }
}

it('流到一半点停止：≤500ms 结束，日志记 cancel，卸载后 0 定时器', async () => {
  const live = new Map<number, { _destroyed?: boolean }>()
  const hook = createHook({
    init(id, type, _t, resource) {
      if (type !== 'Timeout') return
      if (getCallSites(32).some(f => (f.scriptName ?? '').replace(/\\/g, '/').includes('/subscription/run-log.ts'))) live.set(id, resource as { _destroyed?: boolean })
    },
    destroy(id) { live.delete(id) },
  }).enable()
  try {
    let signal: AbortSignal | null | undefined
    const host = await hostFixture(call => hanging(call.body.model, signal))
    // the fixture builds a Request from (input, init); grab init.signal through a wrapper
    const inner = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => { signal = init?.signal ?? (input instanceof Request ? input.signal : undefined); return inner(input, init) }) as typeof fetch
    open.push({ close: async () => { globalThis.fetch = inner; await host.close() } })
    const fork = await host.ctx.plugin(Flash)
    const sid = 'atk-a-stop-0001'
    await host.create(sid)
    const r = await stopAfter(host.ctx, sid, 400)
    console.log(`[atk-a] stop mid-stream: stopMs=${Math.round(r.stopMs)} totalMs=${Math.round(r.totalMs)}`)
    expect(r.stopMs).toBeGreaterThanOrEqual(0)
    expect(r.stopMs).toBeLessThan(500)
    await fork.dispose()
    await new Promise(res => setImmediate(res))
    expect([...live.values()].filter(t => !t._destroyed)).toEqual([])
    const dir = join(host.home, 'state', 'smart-flash-subscriptions', LOG_DIR)
    const rows = existsSync(dir) ? readdirSync(dir).flatMap(n => readFileSync(join(dir, n), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))) : []
    console.log('[atk-a] stop rows', JSON.stringify(rows.filter((x: { k: string }) => x.k === 'req')))
    expect(rows.some((x: { k: string; res?: string }) => x.k === 'req' && x.res === 'cancel')).toBe(true)
  } finally { hook.disable() }
}, 30_000)
