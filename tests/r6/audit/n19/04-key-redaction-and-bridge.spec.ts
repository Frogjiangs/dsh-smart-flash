import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { JobStore } from '../../../../../harness-bridge/src/store.ts'
import { Runner } from '../../../../../harness-bridge/src/runner.ts'
import { liveDesktopAgent } from '../../../../../harness-bridge/src/live-agent.ts'
import { subscriptionsOf } from '../../../../../harness-bridge/src/live-service.ts'
import { followup } from '../../service/host-fixture.ts'
import {
  createN19Harness,
  findLeakedKeys,
  keyVariants,
  N19_KEYS,
  readAllFilesRecursive,
  streamCall,
  writeOpenAICompletionsSSE,
} from './_harness.ts'

type EchoVariant = 'raw' | 'urlEncoded' | 'urlEncodedLowerHex' | 'base64' | 'bearer' | 'firstHalf' | 'secondHalf'

function echoMessage(key: string, variant: EchoVariant, status: number): string {
  const v = keyVariants(key)
  switch (variant) {
    case 'raw': return `Upstream HTTP ${status}: invalid credential ${v.raw} rejected`
    case 'urlEncoded': return `Upstream HTTP ${status}: bad token?api_key=${v.urlEncoded}&src=proxy`
    case 'urlEncodedLowerHex': return `Upstream HTTP ${status}: bad token?api_key=${v.urlEncoded.replace(/%[0-9A-F]{2}/g, m => m.toLowerCase())}&src=proxy`
    case 'base64': return `Upstream HTTP ${status}: auth_blob=${v.base64} denied`
    case 'bearer': return `Upstream HTTP ${status}: rejected Authorization: ${v.bearer}`
    case 'firstHalf': return `Upstream HTTP ${status}: key prefix ${v.firstHalf}... invalid`
    case 'secondHalf': return `Upstream HTTP ${status}: key suffix ...${v.secondHalf} invalid`
  }
}

function bridgeRunnerFor(ctx: Parameters<typeof liveDesktopAgent>[0], db: JobStore, sessionId: string) {
  const agent = liveDesktopAgent(ctx, () => subscriptionsOf(ctx))
  const runner = new Runner(db, `live:${sessionId}`, {
    acquire: async () => sessionId,
    busy: s => agent.inspect(s).busy,
    run: async (s, text, signal, emit) => agent.run(s, text, signal, (type, data) => {
      const d = data as { delta?: unknown; phase?: unknown }
      if (type === 'text' && typeof d?.delta === 'string' && d.delta.length > 0) emit('text', { chars: d.delta.length })
      else if (type === 'progress') emit('progress', { status: d.phase }, true)
    }),
  }, { maxActive: 1, maxQueued: 1, simulation: false, session: sessionId, releaseSlotOnUnconfirmed: true })
  return { agent, runner }
}

describe('N19-KEY & BRIDGE: API key echo redaction across Go/Ollama/new routes, all variants, and all persistence surfaces', () => {
  it('blocks raw, URL-encoded, Base64, Bearer, and half-truncated key echoes on Go, Ollama, qwen-token-plan, and custom openai-completions across stream finish, view, DSH logs, and session JSONL files', async () => {
    const cases: { route: 'go' | 'ollama' | 'qwen-token-plan'; key: string; statuses: (401 | 402 | 403 | 503)[] }[] = [
      { route: 'go', key: N19_KEYS.GO, statuses: [401, 402, 503] },
      { route: 'ollama', key: N19_KEYS.OLLAMA, statuses: [401, 403, 503] },
      { route: 'qwen-token-plan', key: N19_KEYS.QWEN, statuses: [401, 402, 403, 503] },
    ]
    const variants: EchoVariant[] = ['raw', 'urlEncoded', 'urlEncodedLowerHex', 'base64', 'bearer', 'firstHalf', 'secondHalf']
    const leaks: string[] = []

    for (const c of cases) {
      let idx = 0
      const planPairs: { status: 401 | 402 | 403 | 503; variant: EchoVariant }[] = variants.map((variant, i) => ({
        status: c.statuses[i % c.statuses.length]!,
        variant,
      }))

      for (const { status, variant } of planPairs) {
        // 0.2.24: a 5xx on the one picked line now waits out its pause and tries it again instead of failing at once;
        // 503 asks for 7 hours, past what a fresh message queues, so each 503 ends after one send per line. The
        // redaction checks are unchanged.
        const h = await createN19Harness((_req, res) => {
          res.writeHead(status, { 'content-type': 'application/json', ...status === 503 ? { 'retry-after': '25200' } : {} })
          res.end(JSON.stringify({
            error: { type: 'auth_or_upstream_error', message: echoMessage(c.key, variant, status) },
          }))
        })
        try {
          const sid = `n19-key-${c.route}-${status}-${variant}-${++idx}`
          const agent = await h.create(sid)
          await h.rpc(sid, { kind: 'pick', value: c.route })

          // Run via real AgentLoop so DSH writes session JSONL files to disk and emits logs!
          await followup(agent, `probe ${variant}`)
          await (agent.session as unknown as { flush?: () => Promise<void> }).flush?.()
          // Wait for JsonlPersistence batch drain if buffered (500 ms is not enough on a busy machine)
          for (const end = Date.now() + 10_000; Date.now() < end;) {
            const sf = await readAllFilesRecursive(join(h.host.home, 'sessions'))
            if (sf.some(f => f.path.endsWith('.jsonl'))) break
            await new Promise(r => setTimeout(r, 25))
          }

          const events = await agent.session.readEvents()
          const view = h.service.view(sid)
          const sessionFiles = await readAllFilesRecursive(join(h.host.home, 'sessions'))
          const allHomeFiles = await readAllFilesRecursive(h.host.home)
          expect(sessionFiles.some(f => f.path.endsWith('.jsonl')),
            `real session JSONL files must exist on disk; found: ${allHomeFiles.map(f => f.path).join(', ')}`).toBe(true)

          const eventLeaks = findLeakedKeys(events, { [c.route]: c.key })
          const viewLeaks = findLeakedKeys(view, { [c.route]: c.key })
          const logLeaks = findLeakedKeys(h.logs, { [c.route]: c.key })
          const sessionFileLeaks = sessionFiles.flatMap(f => findLeakedKeys(f.content, { [c.route]: c.key }).map(hit => `${f.path}:${hit}`))
          const homeFileLeaks = allHomeFiles.flatMap(f => findLeakedKeys(f.content, { [c.route]: c.key }).map(hit => `${f.path}:${hit}`))

          if (eventLeaks.length) leaks.push(`${c.route}/${status}/${variant} sessionEvents=${eventLeaks.join(',')}`)
          if (viewLeaks.length) leaks.push(`${c.route}/${status}/${variant} view=${viewLeaks.join(',')}`)
          if (logLeaks.length) leaks.push(`${c.route}/${status}/${variant} dshLogs=${logLeaks.join(',')}`)
          if (sessionFileLeaks.length) leaks.push(`${c.route}/${status}/${variant} sessionJSONL=${sessionFileLeaks.join(',')}`)
          if (homeFileLeaks.length && !sessionFileLeaks.length) leaks.push(`${c.route}/${status}/${variant} homeFiles=${homeFileLeaks.join(',')}`)
        } finally {
          await h.close()
        }
      }
    }

    expect(leaks, `Key leaks detected:\n${leaks.join('\n')}`).toEqual([])
  // 28 DSH hosts, one after another: about a second each on a busy machine.
  }, 120_000)

  it('blocks all 6 key echo variants in direct stream finish.reason.failure.message AND in Bridge JobStore task records (SQLite + status + events + trace)', async () => {
    const routes: { route: 'go' | 'ollama' | 'qwen-token-plan'; key: string }[] = [
      { route: 'go', key: N19_KEYS.GO },
      { route: 'ollama', key: N19_KEYS.OLLAMA },
      { route: 'qwen-token-plan', key: N19_KEYS.QWEN },
    ]
    const variants: EchoVariant[] = ['raw', 'urlEncoded', 'urlEncodedLowerHex', 'base64', 'bearer', 'firstHalf', 'secondHalf']
    const leaks: string[] = []

    for (const { route, key } of routes) {
      for (const variant of variants) {
        // 1) Check direct streamCall finish chunk
        const h = await createN19Harness((_req, res) => {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            error: { type: 'authentication_error', message: echoMessage(key, variant, 401) },
          }))
        })
        try {
          const sidDirect = `n19-fin-${route}-${variant}`
          await h.create(sidDirect)
          await h.rpc(sidDirect, { kind: 'pick', value: route })
          const directRes = await streamCall(h.ctx, sidDirect, { text: 'direct key echo' })
          const finLeaks = findLeakedKeys(directRes.finish, { [route]: key })
          if (finLeaks.length) leaks.push(`${route}/${variant} finish=${finLeaks.join(',')}`)
        } finally {
          await h.close()
        }

        // 2) Run real Bridge job directly against the 401 upstream (so Bridge hits the live 401 with echoed key!)
        const hb = await createN19Harness((_req, res) => {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            error: { type: 'authentication_error', message: echoMessage(key, variant, 401) },
          }))
        })
        const dbPath2 = join(hb.host.home, 'bridge-live.sqlite')
        const db2 = new JobStore(dbPath2)
        const sidBridge = `n19-bridge-${route}-${variant}`
        const { runner: runner2 } = bridgeRunnerFor(hb.ctx, db2, sidBridge)
        try {
          await hb.create(sidBridge)
          await hb.rpc(sidBridge, { kind: 'pick', value: route })
          const sub = runner2.submit(
            `req-${route}-${variant}`,
            'bridge probe key echo',
            sidBridge,
          )
          const { job: doneJob } = await runner2.wait(sub.id, 0, 5_000, 'terminal')
          expect(doneJob.state).toBe('failed')
          expect(hb.recorded.length, `Bridge must have dispatched to upstream (${route}/${variant})`).toBeGreaterThanOrEqual(1)
          // Wait briefly for JsonlPersistence batch drain
          for (let tries = 0; tries < 20; tries++) {
            const sf = await readAllFilesRecursive(join(hb.host.home, 'sessions'))
            if (sf.some(f => f.path.endsWith('.jsonl'))) break
            await new Promise(r => setTimeout(r, 25))
          }

          const statusObj = runner2.status(sub.id)
          const eventsObj = runner2.events(sub.id)
          const listObj = runner2.list()
          const traceObj = runner2.trace(sub.id)
          const diskFiles = await readAllFilesRecursive(hb.host.home)
          expect(diskFiles.some(f => f.path.endsWith('.jsonl')), 'session JSONL file should exist on disk').toBe(true)
          expect(diskFiles.some(f => f.path.includes('bridge-live.sqlite')), 'Bridge SQLite file should exist on disk').toBe(true)

          for (const [surface, data] of [
            ['bridge.status', statusObj],
            ['bridge.events', eventsObj],
            ['bridge.list', listObj],
            ['bridge.trace', traceObj],
            ['dsh.logs', hb.logs],
          ] as const) {
            const hits = findLeakedKeys(data, { [route]: key })
            if (hits.length) leaks.push(`${route}/${variant} ${surface}=${hits.join(',')}`)
          }
          for (const f of diskFiles) {
            const hits = findLeakedKeys(f.content, { [route]: key })
            if (hits.length) leaks.push(`${route}/${variant} disk(${f.path.split(/[\\/]/).at(-1)})=${hits.join(',')}`)
          }
        } finally {
          await runner2.stop()
          db2.close()
          await hb.close()
        }
      }
    }

    expect(leaks, `Key leaks across finish / Bridge / disk:\n${leaks.join('\n')}`).toEqual([])
  // Two DSH hosts per variant, one after another: about a second each on a busy machine.
  }, 120_000)

  it('blocks key echoes in 429 (with handover failure) and 200 SSE errors across Go, Ollama, and qwen-token-plan', async () => {
    const routes: { route: 'go' | 'ollama' | 'qwen-token-plan'; key: string }[] = [
      { route: 'go', key: N19_KEYS.GO },
      { route: 'ollama', key: N19_KEYS.OLLAMA },
      { route: 'qwen-token-plan', key: N19_KEYS.QWEN },
    ]
    const leaks: string[] = []
    for (const { route, key } of routes) {
      // 1) 429 with Retry-After: 7 h echoing raw + urlEncoded + firstHalf
      const v = keyVariants(key)
      const h429 = await createN19Harness((_req, res) => {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '25200' })
        res.end(JSON.stringify({
          error: { message: `Rate limited for Bearer ${v.raw} url=${v.urlEncoded} b64=${v.base64} half=${v.firstHalf}` },
        }))
      })
      try {
        const sid = `n19-429-key-${route}`
        await h429.create(sid)
        await h429.rpc(sid, { kind: 'pick', value: route })
        const res = await streamCall(h429.ctx, sid, { text: '429 key echo' })
        const hits = findLeakedKeys({ finish: res.finish, view: h429.service.view(sid), logs: h429.logs }, { [route]: key })
        if (hits.length) leaks.push(`${route}/429=${hits.join(',')}`)
      } finally {
        await h429.close()
      }

      // 2) 200 SSE error echoing secondHalf + base64
      const hSse = await createN19Harness((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ error: { code: 'insufficient_balance', message: `余额不足: tail=${v.secondHalf} b64=${v.base64}` } })}\n\n`)
        res.end()
      })
      try {
        const sid = `n19-200sse-key-${route}`
        await hSse.create(sid)
        await hSse.rpc(sid, { kind: 'pick', value: route })
        const res = await streamCall(hSse.ctx, sid, { text: '200sse key echo' })
        const hits = findLeakedKeys({ finish: res.finish, view: hSse.service.view(sid), logs: hSse.logs }, { [route]: key })
        if (hits.length) leaks.push(`${route}/200sse=${hits.join(',')}`)
      } finally {
        await hSse.close()
      }
    }
    expect(leaks, `Key leaks on 429 / 200 SSE:\n${leaks.join('\n')}`).toEqual([])
  }, 20_000)

  it('Bridge liveDesktopAgent does NOT wrongly reject as subscription-exhausted when Go & Ollama are exhausted and quotaUnknown qwen-token-plan just finished 429 cooldown', async () => {
    let fail429 = true
    const h = await createN19Harness((_req, res, info) => {
      if (fail429) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' })
        res.end(JSON.stringify({ error: { message: 'rate limit' } }))
        return
      }
      writeOpenAICompletionsSSE(res, String(info.body.model), [
        { delta: { role: 'assistant', content: 'bridge qwen ok' } },
        { delta: {}, finish: 'stop', usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } },
      ])
    }, {
      goUsage: () => Response.json({
        usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(key => [key, {
          percent: 100, status: 'rate-limited', resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        }])),
      }),
      ollamaBalance: () => Response.json({ included: { balance_usd: 0, allowance_usd: 14 } }),
    })
    const db = new JobStore(join(h.host.home, 'bridge-qu.sqlite'))
    const sid = 'n19-bridge-qu'
    const { agent: bridgeAgent, runner } = bridgeRunnerFor(h.ctx, db, sid)
    try {
      await h.create(sid)
      // Trigger initial quota checks for Go & Ollama (exhausted) and a 1s 429 on qwen-token-plan
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(new Error('stop after 429')), 400)
      await streamCall(h.ctx, sid, { text: 'prime checks and hit 429', signal: ac.signal })
      clearTimeout(timer)

      // Wait for 1s Retry-After cooldown to expire, then upstream is healthy again
      fail429 = false
      await new Promise(r => setTimeout(r, 1_200))

      // Inspect via liveDesktopAgent: must be available (NOT subscription-exhausted!)
      const inspected = bridgeAgent.inspect(sid)
      expect(inspected.reason, `liveDesktopAgent.inspect wrongly refused: ${JSON.stringify(inspected)}`).not.toBe('subscription-exhausted')
      expect(inspected.available, `liveDesktopAgent.inspect should be available: ${JSON.stringify(inspected)}`).toBe(true)

      // Submit via real Bridge Runner: must complete on qwen-token-plan!
      const sub = runner.submit('req-qu-recover', 'run after cooldown', sid)
      const { job: finalJob } = await runner.wait(sub.id, 0, 8_000, 'terminal')
      expect(finalJob.error, `Bridge wrongly failed: ${JSON.stringify(finalJob)}`).not.toBe('subscription-exhausted')
      expect(finalJob.state, `Bridge job should complete on qwen-token-plan: ${JSON.stringify(finalJob)}`).toBe('completed')
      expect(finalJob.result).toContain('bridge qwen ok')
    } finally {
      await runner.stop()
      db.close()
      await h.close()
    }
  })
})
