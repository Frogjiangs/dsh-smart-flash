/**
 * Real-DSH long-session & compaction regression suite:
 * Mounts real DSH TokenMeter, ToolResultPruner, BasicCompactionEngine, CommandRuntime,
 * dsh-command-compact, and dsh-llm-retry over host-fixture + Smart Flash.
 *
 * Covers:
 * 1. Upstream CONTEXT_WINDOW_EXCEEDED (400/413/silent 200) must NOT cool down healthy lines,
 *    so DSH overflow compaction + retry completes immediately (single route & pinned tool loop).
 * 2. Compaction (purpose: 'compaction') stays on warm `session.last` for KV cache reuse
 *    (2 Go accounts + Ollama, and when spare === 1), while still excluded from speed stats.
 * 3. Context-window-aware routing across heterogeneous lines (1M vs 128K/200K/64K, ASCII & CJK,
 *    busy 1M waits rather than crashing on 128K, never spills to PAYG, single 128K still compacts).
 * 4. End-to-end 800K+ auto-compaction, tool-result pruning, manual /compact, 429 handover, and continuing chat.
 */
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stopwatch } from '../clock.ts'
import { Context } from '@deepseek-ai/cordis'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { APP_IDENTITY } from '@deepseek-ai/dsh-llm'
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry'
import { compactionTriggerTokens } from '../../../subscription/compaction.ts'
import * as Flash from '../../../subscription/index.ts'
import type { LiveCommand, LiveView } from '../../../subscription/contracts.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { liteRouter } from '../lite-router.ts'
import type { EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { request } from '../../../src/client/remote.ts'

const memStore = (initial: EndpointPlan): EndpointStore => {
  let cur = initial
  return { read: () => cur, save: next => (cur = next) }
}
import { hostFixture, GO_MODEL, OLLAMA_MODEL, followup } from './host-fixture.ts'

const DSH_ROOT = 'E:/APP/DeepSeek Harness/resources/app/dsh/node_modules/@deepseek-ai'
const loadDsh = (pkg: string) => import(pathToFileURL(`${DSH_ROOT}/${pkg}/lib/index.js`).href)

const open: Array<{ close(): Promise<unknown> }> = []
afterEach(async () => { await Promise.all(open.splice(0).map(h => h.close())) })

function sseReply(model: string, frames: { delta: object; finish?: string }[], usage: { prompt: number; completion: number }) {
  const data = frames.map(({ delta, finish }, i) => `data: ${JSON.stringify({
    id: `cmp-${model}`, object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    ...(i === frames.length - 1 ? {
      usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion, total_tokens: usage.prompt + usage.completion },
    } : {}),
  })}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(data, { headers: { 'content-type': 'text/event-stream' } })
}

const okReply = (model: string, text: string, prompt = 1000, completion = 30) =>
  sseReply(model, [{ delta: { role: 'assistant', content: text } }, { delta: {}, finish: 'stop' }], { prompt, completion })

const isCompactionWire = (body: { messages: Array<Record<string, unknown>> }) =>
  JSON.stringify(body.messages.at(-1)).includes('CONTEXT CHECKPOINT COMPACTION')

async function mountRealCompaction(ctx: any) {
  const [TokenMeterMod, PrunerMod, CompactionBasicMod, CommandsMod, CommandCompactMod] = await Promise.all([
    loadDsh('dsh-token-meter'),
    loadDsh('dsh-compaction-tool-result-pruner'),
    loadDsh('dsh-compaction-basic'),
    loadDsh('dsh-commands'),
    loadDsh('dsh-command-compact'),
  ])
  await ctx.plugin(LlmRetry)
  await ctx.plugin(TokenMeterMod.default)
  await ctx.plugin(PrunerMod.default)
  await ctx.plugin(CompactionBasicMod.default)
  await ctx.plugin(CommandsMod.default)
  await ctx.plugin(CommandCompactMod)
}

async function ownerRpc(host: Awaited<ReturnType<typeof hostFixture>>, id: string) {
  const client = new Context()
  open.push({ close: () => client.fiber.dispose() })
  const conn = host.ctx.get('connection')!
  const api = conn.createSharedFetchHandler('/api')
  await client.plugin(TypertRegistry)
  await client.plugin((ctx: Context) => installConnection(ctx, {
    interactions: 'none', location: { hostname: '127.0.0.1' },
    transport: { fetch: async (input, init) => api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), conn.browserPeer), openStream: async function* () {} },
  }))
  await client.plugin(clientGateway)
  const panel = client.plugin({ inject: ['remote'], apply() {} })
  await panel
  return (command: LiveCommand) => request(panel.ctx, id, command) as Promise<LiveView>
}

const millionOllama = {
  'ollama-cloud': {
    apiKeyEnv: 'A10_FIXTURE_OLLAMA', api: 'openai-completions', baseURL: 'https://ollama.com/v1',
    models: [{ id: OLLAMA_MODEL, contextWindow: 1_000_000, maxTokens: 65_536 }],
  } as never,
}

describe('Long session & real DSH compaction with Smart Flash', () => {
  describe('1. Upstream CONTEXT_WINDOW_EXCEEDED does not cool down healthy lines', () => {
    it('recovers immediately on a single pinned route (no 30s false cooldown)', async () => {
      let overflowedOnce = false
      const host = await hostFixture((call) => {
        if (isCompactionWire(call.body)) return okReply(call.body.model, 'Overflow checkpoint summary.', 500, 20)
        if (!overflowedOnce && call.body.messages.length >= 5) {
          overflowedOnce = true
          return new Response(JSON.stringify({
            error: {
              message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 140000 tokens.",
              type: 'invalid_request_error',
              code: 'context_length_exceeded',
            },
          }), { status: 400, headers: { 'content-type': 'application/json' } })
        }
        return okReply(call.body.model, 'Recovered answer', 500, 20)
      }, { providers: millionOllama })
      open.push(host)
      await mountRealCompaction(host.ctx)
      await host.ctx.plugin(Flash)

      const agent = await host.create('cmp-overflow-single')
      host.ctx.get('smartFlashSubscriptions')!.pick(agent.session.id, 'go')
      await followup(agent, 'T1: ' + 'a'.repeat(4_000))
      await followup(agent, 'T2: ' + 'b'.repeat(4_000))

      const took = stopwatch()
      const raced = await Promise.race([
        followup(agent, 'T3: overflow').then(() => 'completed' as const),
        new Promise<'stalled'>(r => setTimeout(() => r('stalled'), 2_000)),
      ])
      if (raced === 'stalled') {
        agent.cancel({ kind: 'user' })
        await agent.whenIdle()
      }
      expect(raced).toBe('completed')
      expect(took()).toBeLessThan(2_000)

      const events = await agent.session.readEvents()
      expect(events.filter(e => (e.type as string) === 'compaction/summary')).toHaveLength(1)
      expect(events.filter(e => e.type === 'turn/end').at(-1)?.data.reason).toEqual({ kind: 'completed' })
      const view = host.ctx.get('smartFlashSubscriptions')!.view(agent.session.id)
      const goEp = view.endpoints.find(e => e.route === 'go')!
      expect(goEp.state).toBe('ready')
      expect(goEp.checkState).toBe('ok')
      expect(view.message ?? '').not.toContain('暂停')
    })

    it('recovers immediately mid-tool-loop with 2 routes enabled (pinned retry never stalls on rate_limited)', async () => {
      let stepCalls = 0
      const host = await hostFixture((call) => {
        if (isCompactionWire(call.body)) return okReply(call.body.model, 'Compacted older turns.', 500, 20)
        if (call.body.messages.some(m => JSON.stringify(m).includes('TRIGGER_TOOL_OVERFLOW'))) {
          stepCalls++
          if (stepCalls === 1) {
            return sseReply(call.body.model, [
              { delta: { role: 'assistant', reasoning_content: 'Inspecting file...' } },
              { delta: { tool_calls: [{ index: 0, id: 'call_ovf_1', type: 'function', function: { name: 'big_tool', arguments: '{}' } }] } },
              { delta: {}, finish: 'tool_calls' },
            ], { prompt: 1000, completion: 20 })
          }
          if (stepCalls === 2) {
            return new Response(JSON.stringify({
              error: { message: 'Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes' },
            }), { status: 400, headers: { 'content-type': 'application/json' } })
          }
        }
        return okReply(call.body.model, 'Tool loop finished cleanly.', 500, 20)
      }, { providers: millionOllama })
      open.push(host)
      await mountRealCompaction(host.ctx)
      ;(host.ctx.get('tools') as any).register({
        name: 'big_tool', description: 'Return output',
        parameters: { type: 'object', properties: {} },
        host: 'independent',
        output: { schema: { type: 'string' }, render: (_a: unknown, text: string) => [{ type: 'text', text }] },
        async execute() { return 'TOOL_OUTPUT' },
      })
      await host.ctx.plugin(Flash)

      const agent = await host.create('cmp-overflow-tool')
      await followup(agent, 'T1: ' + 'a'.repeat(4_000))
      await followup(agent, 'T2: ' + 'b'.repeat(4_000))

      const raced = await Promise.race([
        followup(agent, 'T3 TRIGGER_TOOL_OVERFLOW').then(() => 'completed' as const),
        new Promise<'stalled'>(r => setTimeout(() => r('stalled'), 2_000)),
      ])
      if (raced === 'stalled') {
        agent.cancel({ kind: 'user' })
        await agent.whenIdle()
      }
      expect(raced).toBe('completed')

      const view = host.ctx.get('smartFlashSubscriptions')!.view(agent.session.id)
      expect(view.endpoints.filter(e => e.enabled).every(e => e.state === 'ready')).toBe(true)
      // Compaction and post-compaction retry stayed on the same warm provider!
      const compactCall = host.prepared.find(o => o.purpose === 'compaction')
      expect(compactCall?.provider).toBe(host.prepared[0]!.provider)
    })

    it('handles HTTP 413 request_too_large and silent 200 overflow without cooling down the line', async () => {
      for (const mode of ['413', 'silent200'] as const) {
        let fired = false
        const host = await hostFixture((call) => {
          if (isCompactionWire(call.body)) return okReply(call.body.model, 'Recovered.', 500, 20)
          if (!fired && call.body.messages.length >= 5) {
            fired = true
            return mode === '413'
              ? new Response(JSON.stringify({ error: { type: 'request_too_large', message: 'Request exceeds the maximum size' } }), {
                status: 413, headers: { 'content-type': 'application/json' },
              })
              : okReply(call.body.model, 'truncated', 1_050_000, 10)
          }
          return okReply(call.body.model, 'OK', 500, 20)
        }, { providers: millionOllama })
        open.push(host)
        await mountRealCompaction(host.ctx)
        await host.ctx.plugin(Flash)

        const agent = await host.create(`cmp-ovf-${mode}`)
        host.ctx.get('smartFlashSubscriptions')!.pick(agent.session.id, 'go')
        await followup(agent, 'T1: ' + 'a'.repeat(4_000))
        await followup(agent, 'T2: ' + 'b'.repeat(4_000))
        const raced = await Promise.race([
          followup(agent, 'T3: trigger').then(() => 'completed' as const),
          new Promise<'stalled'>(r => setTimeout(() => r('stalled'), 2_000)),
        ])
        if (raced === 'stalled') {
          agent.cancel({ kind: 'user' })
          await agent.whenIdle()
        }
        expect(raced, mode).toBe('completed')
        const goEp = host.ctx.get('smartFlashSubscriptions')!.view(agent.session.id).endpoints.find(e => e.route === 'go')!
        expect(goEp.state, mode).toBe('ready')
      }
    })
  })

  describe('2. Compaction preserves warm KV cache on session.last', () => {
    // CheckpointChoice post-compaction switch test removed in 0.5.0 (checkpoint-choice.ts deleted).

    it('stays on warm go-1 instead of jumping to cold go-2 in 2-Go + 1-Ollama topology', async () => {
      const providers: Record<string, any> = {
        'opencode-go': { apiKeyEnv: 'A10_FIXTURE_GO', models: [{ id: GO_MODEL }] },
        'opencode-go-2': {
          apiKeyEnv: 'A10_FIXTURE_GO_2', api: 'openai-completions',
          baseURL: 'https://opencode.ai/inference/go/openai/v1',
          models: [{ id: GO_MODEL, contextWindow: 1_000_000, maxTokens: 384_000 }],
        },
        'ollama-cloud': {
          apiKeyEnv: 'A10_FIXTURE_OLLAMA', api: 'openai-completions', baseURL: 'https://ollama.com/v1',
          models: [{ id: OLLAMA_MODEL, contextWindow: 1_000_000, maxTokens: 65_536 }],
        },
      }
      const host = await hostFixture((call) => {
        if (isCompactionWire(call.body)) return okReply(call.body.model, 'Warm KV summary.', 2_000, 20)
        return okReply(call.body.model, 'Answer.', 2_000, 20)
      }, { providers, credentials: { A10_FIXTURE_GO_2: 'a10-offline-test-go-2' } })
      open.push(host)
      await mountRealCompaction(host.ctx)
      await host.ctx.plugin(Flash)

      const agent = await host.create('cmp-2go-warm')
      const rpc = await ownerRpc(host, agent.session.id)
      const v0 = await rpc({ kind: 'read' })
      const plan = structuredClone(v0.endpointPlan)
      plan.groups.push({ id: 'go-2-grp', route: 'go', label: 'Go 2', limit: 2 })
      plan.endpoints.push({ id: 'go-2', label: 'Go 2', route: 'go', group: 'go-2-grp', limit: 2, enabled: true, providerRef: 'opencode-go-2' })
      await rpc({ kind: 'saveEndpoints', plan })
      await rpc({ kind: 'refresh' })

      host.ctx.get('smartFlashSubscriptions')!.pick(agent.session.id, 'go')
      await followup(agent, 'T1: ' + 'a'.repeat(8_000))
      await followup(agent, 'T2: ' + 'b'.repeat(8_000))
      const warmProvider = host.prepared[0]!.provider

      const commands = host.ctx.get('commands') as any
      const exec = await commands.execute(agent, '/compact', [], new AbortController().signal)
      expect(exec?.result.kind).toBe('success')

      const compactCall = host.prepared.at(-1)!
      expect(compactCall.purpose).toBe('compaction')
      expect(compactCall.provider).toBe(warmProvider)
      // Compaction receipt is still marked auxiliary
      const receipts = host.ctx.get('smartFlashSubscriptions')!.view(agent.session.id).receipts
      expect(receipts.at(-1)?.auxiliary).toBe(true)
    })

  })

  describe('3. Context-window-aware routing across heterogeneous lines', () => {
    it('routes oversized ASCII and CJK requests to 1M Go instead of 128K Ollama', async () => {
      const host = await hostFixture((call) => {
        const isOllama = call.url.includes('ollama')
        const rawText = JSON.stringify(call.body.messages)
        // Approximate real token count: Chinese chars ≈ 1 tok/char, ASCII ≈ 0.25 tok/char
        const cjkCount = (rawText.match(/[\u2E80-\u9FFF]/g) ?? []).length
        const approxTokens = Math.ceil((rawText.length - cjkCount) / 4 + cjkCount)
        if (isOllama && approxTokens > 128_000) {
          return new Response(JSON.stringify({
            error: { message: 'prompt too long; exceeded max context length by 40000 tokens' },
          }), { status: 400, headers: { 'content-type': 'application/json' } })
        }
        return okReply(call.body.model, 'Handled on big line', approxTokens, 20)
      }) // default host-fixture: Go = 1M, Ollama = 128K
      open.push(host)
      await mountRealCompaction(host.ctx)
      await host.ctx.plugin(Flash)

      // 150K-token ASCII prompt (600K chars)
      const a1 = await host.create('cmp-hetero-ascii')
      await followup(a1, 'Large ASCII file:\n' + 'x'.repeat(600_000))
      expect(host.prepared.at(-1)?.provider).toBe('opencode-go')
      expect((await a1.session.readEvents()).filter(e => e.type === 'turn/end').at(-1)?.data.reason).toEqual({ kind: 'completed' })

      // 160K-char Chinese prompt (~160K real tokens, DSH chars/4 only estimates 40K!)
      const a2 = await host.create('cmp-hetero-cjk')
      await followup(a2, '中文长文档：\n' + '甲乙丙丁戊己庚辛壬癸'.repeat(16_000))
      expect(host.prepared.at(-1)?.provider).toBe('opencode-go')
      expect((await a2.session.readEvents()).filter(e => e.type === 'turn/end').at(-1)?.data.reason).toEqual({ kind: 'completed' })
    })

    it('excludes an enabled <128K line (64K) so requests succeed on 1M Go instead of failing CAPABILITY', async () => {
      const host = await hostFixture((call) => okReply(call.body.model, 'OK on Go', 100, 10), {
        providers: {
          'ollama-cloud': {
            apiKeyEnv: 'A10_FIXTURE_OLLAMA', api: 'openai-completions', baseURL: 'https://ollama.com/v1',
            models: [{ id: OLLAMA_MODEL, contextWindow: 64_000, maxTokens: 32_000 }],
          } as never,
        },
      })
      open.push(host)
      await mountRealCompaction(host.ctx)
      await host.ctx.plugin(Flash)

      const agent = await host.create('cmp-exclude-64k')
      await followup(agent, 'Hello world')
      expect(host.prepared.map(o => o.provider)).toEqual(['opencode-go'])
      expect((await agent.session.readEvents()).filter(e => e.type === 'turn/end').at(-1)?.data.reason).toEqual({ kind: 'completed' })
    })


    it('waits for busy 1M Go rather than dispatching an oversized 200K request to idle 128K Ollama', async () => {
      const plan = {
        revision: 1,
        groups: [
          { id: 'g', route: 'go' as const, label: 'Go', limit: 1 },
          { id: 'o', route: 'ollama' as const, label: 'Ollama', limit: 2 },
          { id: 'off', route: 'official' as const, label: 'Official', limit: 1 },
        ],
        endpoints: [
          { id: 'go-1', label: 'Go 1', route: 'go' as const, group: 'g', limit: 1, enabled: true, providerRef: 'opencode-go' },
          { id: 'ol-1', label: 'Ollama 1', route: 'ollama' as const, group: 'o', limit: 2, enabled: true, providerRef: 'ollama-cloud' },
          { id: 'off-1', label: 'Official', route: 'official' as const, group: 'off', limit: 1, enabled: false },
        ],
      }
      const router = liteRouter(
        memStore(plan),
        async ep => ({
          route: ep.route,
          provider: ep.providerRef!,
          model: ep.route === 'go' ? GO_MODEL : OLLAMA_MODEL,
          baseURL: ep.route === 'go' ? 'https://opencode.ai/inference/go/openai/v1' : 'https://ollama.com/v1',
          account: `acc-${ep.id}`,
          eligible: true,
          checkedAt: Date.now(),
        }),
        () => true,
        { contextWindow: ep => ep.route === 'go' ? 1_000_000 : 128_000 },
      )
      try {
        await router.refresh(new AbortController().signal)
        // Occupy go-1's only slot
        const hold = await router.acquire('s-hold', new AbortController().signal, 'opencode-go')
        expect(hold.admit()).toBe(true)

        // Start a 200K request: must wait for go-1, NOT grab idle 128K ol-1
        let resolved: string | undefined
        const pending = router.acquire('s-big', new AbortController().signal, undefined, undefined, { minContextTokens: 200_000 })
          .then(l => { resolved = l.endpointId; l.finish({ state: 'ok' }) })
        await new Promise(r => setTimeout(r, 30))
        expect(resolved).toBeUndefined()

        // Release go-1 -> s-big immediately lands on go-1!
        hold.finish({ state: 'ok' })
        await pending
        expect(resolved).toBe('go-1')
      } finally {
        router.dispose()
      }
    })

    it('when all enabled lines are 128K, an oversized prompt still reaches upstream so DSH auto-compacts and retries', async () => {
      let overflowedOnce = false
      const host = await hostFixture((call) => {
        if (isCompactionWire(call.body)) return okReply(call.body.model, 'Compacted for 128K.', 10_000, 20)
        if (!overflowedOnce && call.body.messages.length >= 5) {
          overflowedOnce = true
          return new Response(JSON.stringify({
            error: { message: 'prompt too long; exceeded max context length' },
          }), { status: 400, headers: { 'content-type': 'application/json' } })
        }
        return okReply(call.body.model, 'OK on 128K', 10_000, 20)
      })
      open.push(host)
      await mountRealCompaction(host.ctx)
      await host.ctx.plugin(Flash)

      const agent = await host.create('cmp-all-128k')
      const rpc = await ownerRpc(host, agent.session.id)
      const v0 = await rpc({ kind: 'read' })
      const plan = structuredClone(v0.endpointPlan)
      plan.endpoints.find(e => e.route === 'go')!.enabled = false
      await rpc({ kind: 'saveEndpoints', plan })
      await rpc({ kind: 'refresh' })

      await followup(agent, 'T1: ' + 'a'.repeat(8_000))
      await followup(agent, 'T2: ' + 'b'.repeat(8_000))
      // T3 has 150K tokens (> 128K) on a 128K-only setup: reaches Ollama -> 400 overflow -> DSH compacts -> retries immediately!
      await followup(agent, 'T3: ' + 'c'.repeat(560_000))
      const events = await agent.session.readEvents()
      expect(events.filter(e => (e.type as string) === 'compaction/summary').length).toBeGreaterThanOrEqual(1)
      expect(events.filter(e => e.type === 'turn/end').at(-1)?.data.reason).toEqual({ kind: 'completed' })
    })
  })

  describe('4. End-to-end auto compaction, manual /compact, 429 handover, and continued chat', () => {
    it('runs 800K+ auto pressure compaction + tool pruning + manual /compact + 429 handover and keeps chatting', async () => {
      let compactCount = 0
      let manual = false
      const manualRoutes: string[] = []
      const host = await hostFixture((call) => {
        if (isCompactionWire(call.body)) {
          compactCount++
          if (manual) manualRoutes.push(call.url)
          // Attach the 429 to the manual operation, independent of the automatic pressure threshold.
          if (manual && manualRoutes.length === 1) {
            return new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), {
              status: 429, headers: { 'content-type': 'application/json', 'retry-after': '1' },
            })
          }
          return okReply(call.body.model, `Checkpoint summary #${compactCount}.`, 100_000, 30)
        }
        return okReply(call.body.model, 'Continuing work cleanly.', 100_000, 30)
      }, { providers: millionOllama })
      open.push(host)
      await mountRealCompaction(host.ctx)
      await host.ctx.plugin(Flash)

      const agent = await host.create('cmp-e2e-full')
      // Two of these are just past where this DSH compacts: ~280K tokens each up to 0.3, ~465K from 0.4 on.
      const bigTurn = 'function buildStep() { return 1; }\n'.repeat(Math.round(compactionTriggerTokens(1_000_000, APP_IDENTITY.version) * 0.517 * 4 / 35))
      await followup(agent, 'T1:\n' + bigTurn)
      await followup(agent, 'T2:\n' + bigTurn)
      await followup(agent, 'T3:\n' + bigTurn)
      // Two consecutive large inputs already exceed the threshold. Up to 0.3 DSH keeps the last whole turn, so the
      // third large input crosses it again; from 0.4 on it keeps short quotes only, and the third input fits.
      const auto = /^0\.[0-3]\./.test(APP_IDENTITY.version) ? 2 : 1
      await followup(agent, 'T4: continue after auto compact')

      const eventsAfterAuto = await agent.session.readEvents()
      expect(eventsAfterAuto.filter(e => (e.type as string) === 'compaction/summary')).toHaveLength(auto)
      expect(compactCount).toBe(auto)
      expect(eventsAfterAuto.filter(e => e.type === 'turn/end').every(e => e.data.reason.kind === 'completed')).toBe(true)

      // Add another turn then trigger manual /compact (first attempt gets 429 -> hands over to other route!)
      await followup(agent, 'T5:\n' + 'm'.repeat(16_000))
      const commands = host.ctx.get('commands') as any
      manual = true
      const exec = await commands.execute(agent, '/compact', [], new AbortController().signal)
      manual = false
      expect(exec?.result.kind).toBe('success')
      expect(manualRoutes).toHaveLength(2)
      expect(new Set(manualRoutes).size).toBe(2)

      // Continue chatting cleanly after manual /compact
      await followup(agent, 'T6: final check after manual compact')
      const finalEvents = await agent.session.readEvents()
      expect(finalEvents.filter(e => (e.type as string) === 'compaction/summary')).toHaveLength(auto + 1)
      expect(finalEvents.filter(e => e.type === 'assistant/message')).toHaveLength(6)
      expect(finalEvents.filter(e => e.type === 'turn/end' && e.data.reason.kind === 'completed')).toHaveLength(6)
    })
  })
})
