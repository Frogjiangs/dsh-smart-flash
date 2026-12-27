import { describe, expect, it } from 'vitest'
import {
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  type ContentBlock,
  type RequestMessage,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import {
  createN19Harness,
  findLeakedKeys,
  streamCall,
  writeAnthropicSSE,
  writeOpenAICompletionsSSE,
  writeOpenAIResponsesSSE,
  type RecordedWireRequest,
} from './_harness.ts'

const TOOLS: ToolSchema[] = [
  {
    name: 'lookup_weather',
    description: 'Look up weather for a city',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  },
  {
    name: 'lookup_time',
    description: 'Look up local time for a timezone',
    parameters: { type: 'object', properties: { tz: { type: 'string' } }, required: ['tz'] },
  },
]

const SAMPLE_IMAGE_BLOCK: ContentBlock = {
  type: 'image',
  attachment: {
    attachmentId: 'att-n19-img-001' as any,
    mediaType: 'image/png',
    bytes: 256,
    width: 100,
    height: 100,
    name: 'sample.png',
  },
}

describe('N19-1: 0.2.18 protocol enforcement (openai-completions enabled; anthropic-messages & openai-responses blocked)', () => {
  it('openai-completions parity vs Go (Go, Ollama, qwen-token-plan, custom openai-completions): streaming, thinking, parallel tools, image placeholder, max-tokens truncation, usage, and wire body/headers audit', async () => {
    const modeByCall: string[] = []
    const h = await createN19Harness((_req, res, info) => {
      const mode = modeByCall.shift() ?? 'text-think-tools'
      const model = String(info.body.model)
      if (mode === 'truncated') {
        writeOpenAICompletionsSSE(res, model, [
          { delta: { role: 'assistant', content: 'partial cut' } },
          { delta: {}, finish: 'length', usage: { prompt_tokens: 120, completion_tokens: 64, total_tokens: 184, prompt_tokens_details: { cached_tokens: 20 } } },
        ])
        return
      }
      if (mode === 'final') {
        writeOpenAICompletionsSSE(res, model, [
          { delta: { role: 'assistant', content: 'Completions ' } },
          { delta: { content: 'done.' } },
          { delta: {}, finish: 'stop', usage: { prompt_tokens: 180, completion_tokens: 18, total_tokens: 198, prompt_tokens_details: { cached_tokens: 30 } } },
        ])
        return
      }
      writeOpenAICompletionsSSE(res, model, [
        { delta: { role: 'assistant', reasoning_content: 'comp think step' } },
        { delta: { content: 'calling ' } },
        { delta: { content: 'tools' } },
        { delta: { tool_calls: [{ index: 0, id: 'call_c_1', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"NYC"}' } }] } },
        { delta: { tool_calls: [{ index: 1, id: 'call_c_2', type: 'function', function: { name: 'lookup_time', arguments: '{"tz":"EST"}' } }] } },
        { delta: {}, finish: 'tool_calls', usage: { prompt_tokens: 120, completion_tokens: 42, total_tokens: 162, prompt_tokens_details: { cached_tokens: 20 } } },
      ])
    })

    try {
      const sid = 'n19-proto-oai-SECRET-LOCAL-ID'
      await h.create(sid)

      const routes = [
        { route: 'go', label: 'go-baseline' },
        { route: 'ollama', label: 'ollama-baseline' },
        { route: 'qwen-token-plan', label: 'qwen-openai-completions' },
      ] as const

      for (const r of routes) {
        const sessionId = `${sid}-${r.route}`
        await h.create(sessionId)
        await h.rpc(sessionId, { kind: 'pick', value: r.route })

        // 1) Streaming text + thinking + 2 parallel tool calls + system + temperature + image input
        modeByCall.push('text-think-tools')
        const msgs1: RequestMessage[] = [
          createSystemMessage('You are helpful.'),
          { role: 'user', content: [{ type: 'text', text: 'Check weather and time.' }, SAMPLE_IMAGE_BLOCK] },
        ]
        const res1 = await streamCall(h.ctx, sessionId, { messages: msgs1, tools: TOOLS, maxTokens: 512, temperature: 0.3 })
        const wire1 = h.recorded.at(-1)!

        expect(res1.finish?.reason.kind, `${r.label} tool-calls finish`).toBe('tool-calls')
        expect(res1.text, `${r.label} text`).toBe('calling tools')
        expect(res1.reasoning, `${r.label} reasoning`).toContain('think step')
        expect(res1.toolCalls, `${r.label} parallel tools`).toHaveLength(2)
        expect(res1.toolCalls.map(t => t.name)).toEqual(['lookup_weather', 'lookup_time'])
        expect(res1.usage?.inputTokens, `${r.label} inputTokens`).toBe(100)
        expect(res1.usage?.outputTokens, `${r.label} outputTokens`).toBe(42)
        expect(res1.usage?.cacheReadTokens, `${r.label} cacheReadTokens`).toBe(20)
        expect(wire1.rawBody, `${r.label} no raw image`).not.toContain('image_url')
        expect(wire1.rawBody, `${r.label} no base64 image`).not.toContain('"type":"image"')
        expect(wire1.body.temperature, `${r.label} temperature`).toBe(0.3)
        expect(wire1.body.max_completion_tokens ?? wire1.body.max_tokens, `${r.label} maxTokens`).toBe(512)
        expect(wire1.body.stream, `${r.label} stream`).toBe(true)

        // 2) Continue unfinished turn with tool results + replayState from res1
        modeByCall.push('final')
        const assistantMsg = createAssistantMessage({
          source: {
            provider: 'smart-flash-live',
            model: 'flash-1214',
            ...(res1.finish?.replayState ? { replayState: res1.finish.replayState } : {}),
          },
          content: [
            { type: 'reasoning', text: res1.reasoning },
            { type: 'text', text: res1.text },
            ...res1.toolCalls.map(tc => ({ type: 'tool-call' as const, id: tc.id as any, name: tc.name, arguments: tc.arguments })),
          ],
        })
        const msgs2: RequestMessage[] = [
          ...msgs1,
          assistantMsg,
          createToolResultMessage({ callId: res1.toolCalls[0]!.id as any, content: [{ type: 'text', text: '72F sunny' }], isError: false }),
          createToolResultMessage({ callId: res1.toolCalls[1]!.id as any, content: [{ type: 'text', text: '12:45 EST' }], isError: false }),
        ]
        const res2 = await streamCall(h.ctx, sessionId, { messages: msgs2, tools: TOOLS, maxTokens: 512 })
        expect(res2.finish?.reason.kind, `${r.label} continuation finish`).toBe('stop')
        expect(res2.text, `${r.label} continuation text`).toContain('done.')

        // 3) Truncated response (max-tokens)
        modeByCall.push('truncated')
        const res3 = await streamCall(h.ctx, sessionId, { text: 'write a very long essay', maxTokens: 64 })
        expect(res3.finish?.reason.kind, `${r.label} max-tokens finish`).toBe('max-tokens')
        expect(res3.text).toBe('partial cut')

        // The provider is told DSH's own name, not the library's and not another client's.
        expect(wire1.headers['user-agent'], `${r.label} user-agent`).toMatch(/^deepseek-harness\//)
        // Non-Go routes must NOT receive x-opencode-session; no route may leak raw local sessionId
        if (r.route !== 'go') {
          expect(wire1.headers['x-opencode-session'], `${r.label} must not send x-opencode-session`).toBeUndefined()
        } else {
          expect(wire1.headers['x-opencode-session']).toMatch(/^dsh-[a-f0-9]{32}$/)
        }
        const wireDump = JSON.stringify({ headers: wire1.headers, body: wire1.body })
        expect(wireDump, `${r.label} raw local sessionId must not leave host`).not.toContain(sessionId)

        const view = h.service.view(sessionId)
        expect(findLeakedKeys(view)).toEqual([])
        expect(findLeakedKeys(h.logs)).toEqual([])
      }
    } finally {
      await h.close()
    }
  })

  it('anthropic-messages and openai-responses are recognized as excluded: never auto-enrolled, manual optInChannel & saveEndpoints rejected, zero wire requests sent', async () => {
    const h = await createN19Harness((_req, _res, info) => {
      throw new Error(`Blocked protocol must NEVER send any wire request, got ${info.origUrl}`)
    }, {
      providers: {
        'n19-custom-anth': {
          displayName: 'N19 Custom Anthropic',
          apiKeyEnv: 'N19_KEY_ANTHROPIC',
          api: 'anthropic-messages',
          baseURL: 'https://anth-custom.n19.example',
          models: [{ id: 'deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }],
        },
        'vercel-ai-gateway': {
          displayName: 'Vercel Anthropic',
          apiKeyEnv: 'N19_KEY_ANTHROPIC',
          api: 'anthropic-messages',
          baseURL: 'https://ai-gateway.vercel.sh',
          models: [{ id: 'deepseek/deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }],
        },
      },
    })

    try {
      const sid = 'n19-block-non-oai'
      await h.create(sid)
      const view = await h.rpc(sid, { kind: 'read' })

      const blockedProviders = ['n19-responses', 'fireworks', 'n19-custom-anth', 'vercel-ai-gateway'] as const
      for (const pid of blockedProviders) {
        // 1) Third-party non-subscription / blocked protocols are not listed or enabled.
        const item = view.discovered?.find(d => d.providerId === pid)
        expect(item?.enabled, `${pid} must not be enabled`).not.toBe(true)

        // 2) Not present in active endpoints / endpointPlan
        expect(view.endpoints.some(e => e.providerRef === pid), `${pid} must not auto-enroll`).toBe(false)

        // 3) Manual saveEndpoints trying to force-add the provider MUST reject
        const forcedPlan = structuredClone(view.endpointPlan)
        const route = pid === 'fireworks' ? 'fireworks' : pid === 'vercel-ai-gateway' ? 'vercel-ai-gateway' : pid
        const gid = `${route}-forced-g`
        forcedPlan.groups.push({ id: gid, route, label: 'Forced', limit: 2 })
        forcedPlan.endpoints.push({
          id: `${route}-forced-1`,
          label: pid,
          route,
          group: gid,
          limit: 2,
          enabled: true,
          providerRef: pid,
          paidApproved: true,
        })
        await expect(
          h.rpc(sid, { kind: 'saveEndpoints', plan: forcedPlan }),
          `${pid} manual saveEndpoints must fail`,
        ).rejects.toThrow()
      }

      // 5) Even if Go & Ollama are disabled/exhausted, zero wire calls ever go to anthropic-messages / openai-responses
      expect(h.recorded).toHaveLength(0)
    } finally {
      await h.close()
    }
  })

  it('openai-completions provider with profile reasoning="high" does not silently enable thinking or alter approved controls', async () => {
    const h = await createN19Harness((_req, res, info) => {
      writeOpenAICompletionsSSE(res, String(info.body.model), [
        { delta: { role: 'assistant', content: 'ok' } },
        { delta: {}, finish: 'stop', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
      ])
    }, {
      providers: {
        deepseek: {
          displayName: 'DeepSeek With Profile Reasoning',
          apiKeyEnv: 'N19_KEY_CUSTOM_OAI',
          api: 'openai-completions',
          baseURL: 'https://api.deepseek.com/v1',
          reasoning: 'high',
          compat: { thinkingFormat: 'deepseek' },
          models: [{
            id: 'deepseek-v4.1-flash-1214',
            contextWindow: 128_000,
            maxTokens: 65_536,
            reasoningEfforts: { off: null, high: 'high' },
          }],
        },
      },
      beforeForward: url => url === 'https://api.deepseek.com/user/balance'
        ? Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88.00' }] })
        : undefined,
    })
    try {
      const sid = 'n19-oai-reason-prof'
      await h.create(sid)
      const v0 = await h.rpc(sid, { kind: 'read' })
      const plan = structuredClone(v0.endpointPlan)
      const official = plan.endpoints.find(e => e.route === 'deepseek-api')!
      await h.rpc(sid, { kind: 'saveEndpoints', plan })
      /* 0.3.5: 只有 setOfficial 能动官方开关 */ await h.rpc(sid, { kind: 'setOfficial', on: true, id: official.id })
      await h.rpc(sid, { kind: 'pick', value: 'deepseek-api' })
      const res = await streamCall(h.ctx, sid, { text: 'hello', maxTokens: 512, temperature: 0.4 })
      // Either refused cleanly before wire with CAPABILITY (0 wire sends), OR sent without enabling thinking / altering controls!
      if (h.recorded.length > 0) {
        const body = h.recorded.at(-1)!.body
        expect(body.max_completion_tokens ?? body.max_tokens).toBe(512)
        expect(body.temperature).toBe(0.4)
        expect(body.reasoning_effort).toBeUndefined()
        expect(body.thinking).not.toEqual({ type: 'enabled' })
      } else {
        expect(res.finish?.reason.kind).toBe('error')
      }
    } finally {
      await h.close()
    }
  })

  // ── Future protocol deep tests (skipped in 0.2.18 per ruling: only openai-completions enabled; re-enable when anthropic-messages / openai-responses open) ──

  it.skip('[未来放开 anthropic-messages / openai-responses 时启用] full protocol parity & local sessionId privacy check', async () => {
    const modeByCall: string[] = []
    const h = await createN19Harness((_req, res, info) => {
      const mode = modeByCall.shift() ?? 'text-think-tools'
      const isAnthropic = info.origUrl.includes('fireworks.ai')
      if (isAnthropic) {
        if (mode === 'truncated') {
          writeAnthropicSSE(res, [
            { event: 'message_start', data: { type: 'message_start', message: { id: 'm_t', type: 'message', role: 'assistant', model: String(info.body.model), content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } } },
            { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
            { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial cut' } } },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
            { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: { output_tokens: 64 } } },
            { event: 'message_stop', data: { type: 'message_stop' } },
          ])
          return
        }
        writeAnthropicSSE(res, [
          { event: 'message_start', data: { type: 'message_start', message: { id: 'm_1', type: 'message', role: 'assistant', model: String(info.body.model), content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } } },
          { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'anth think' } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_001' } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
          { event: 'content_block_start', data: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'ok' } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
          { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } } },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ])
        return
      }
      writeOpenAIResponsesSSE(res, [
        { type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm1', role: 'assistant', status: 'in_progress', content: [] } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'ok' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] } },
        { type: 'response.completed', response: { id: 'resp_1', status: 'completed', usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } },
      ])
    })
    try {
      const sid = 'n19-future-proto-SECRET-LOCAL-ID'
      await h.create(sid)
      await h.rpc(sid, { kind: 'optInChannel', providerId: 'n19-responses', enabled: true, confirmPaid: true, price: { miss: 0.15, hit: 0.003, out: 0.6 } } as never)
      await h.rpc(sid, { kind: 'pick', value: 'n19-responses' })
      await streamCall(h.ctx, sid, { text: 'check session leak', maxTokens: 512 })
      const wire: RecordedWireRequest = h.recorded.at(-1)!
      // Must NOT leak raw local sessionId in session-id / x-client-request-id / prompt_cache_key!
      expect(JSON.stringify({ headers: wire.headers, body: wire.body })).not.toContain(sid)
    } finally {
      await h.close()
    }
  })

  it.skip('[未来放开 openai-responses 时启用] maxTokens < 16 silently clamped to 16 by pi-ai', async () => {
    const h = await createN19Harness((_req, res) => {
      writeOpenAIResponsesSSE(res, [
        { type: 'response.created', response: { id: 'resp_sm', status: 'in_progress' } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm1', role: 'assistant', status: 'in_progress', content: [] } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'ok' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] } },
        { type: 'response.completed', response: { id: 'resp_sm', status: 'completed', usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } } },
      ])
    })
    try {
      const sid = 'n19-future-maxtok'
      await h.create(sid)
      await h.rpc(sid, { kind: 'optInChannel', providerId: 'n19-responses', enabled: true, confirmPaid: true, price: { miss: 0.15, hit: 0.003, out: 0.6 } } as never)
      await h.rpc(sid, { kind: 'pick', value: 'n19-responses' })
      await streamCall(h.ctx, sid, { text: 'hi', maxTokens: 8 })
      expect(h.recorded.at(-1)!.body.max_output_tokens).toBe(16)
    } finally {
      await h.close()
    }
  })

  it.skip('[未来放开 anthropic-messages 时启用] fireworks .../inference/v1 double /v1/v1/messages path bug', async () => {
    const h = await createN19Harness((_req, res) => {
      writeAnthropicSSE(res, [
        { event: 'message_start', data: { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: 'accounts/fireworks/models/deepseek-v4p1-flash-1214', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } } },
        { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } } },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
        { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } } },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ])
    }, {
      providers: {
        fireworks: {
          displayName: 'Fireworks v1 Anthropic',
          apiKeyEnv: 'N19_KEY_ANTHROPIC',
          api: 'anthropic-messages',
          baseURL: 'https://api.fireworks.ai/inference/v1',
          models: [{ id: 'accounts/fireworks/models/deepseek-v4p1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }],
        },
      },
    })
    try {
      const sid = 'n19-future-fw-v1'
      await h.create(sid)
      await h.rpc(sid, { kind: 'optInChannel', providerId: 'fireworks', enabled: true, confirmPaid: true, price: { miss: 0.15, hit: 0.003, out: 0.6 } } as never)
      await h.rpc(sid, { kind: 'pick', value: 'fireworks' })
      await streamCall(h.ctx, sid, { text: 'hello' })
      expect(h.recorded.at(-1)!.origUrl).not.toContain('/v1/v1/messages')
    } finally {
      await h.close()
    }
  })

  it.skip('[未来放开 anthropic-messages 时启用] compat.supportsMessageThreads duplicate wire send bypassing adapter header gate', async () => {
    let calls = 0
    const h = await createN19Harness((_req, res) => {
      calls++
      if (calls === 1) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'thread: Extra inputs are not permitted' } }))
        return
      }
      writeAnthropicSSE(res, [
        { event: 'message_start', data: { type: 'message_start', message: { id: 'm_dup', type: 'message', role: 'assistant', model: 'deepseek-v4.1-flash-1214', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } } },
        { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'resent!' } } },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
        { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } } },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ])
    }, {
      providers: {
        'n19-anth-thread': {
          displayName: 'Anthropic Threaded',
          apiKeyEnv: 'N19_KEY_ANTHROPIC',
          api: 'anthropic-messages',
          baseURL: 'https://anth-thread.n19.example',
          compat: { supportsMessageThreads: true },
          models: [{ id: 'deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }],
        },
      },
    })
    try {
      const sid = 'n19-future-anth-dup'
      await h.create(sid)
      await h.rpc(sid, { kind: 'optInChannel', providerId: 'n19-anth-thread', enabled: true, confirmPaid: true, price: { miss: 0.15, hit: 0.003, out: 0.6 } } as never)
      await h.rpc(sid, { kind: 'pick', value: 'n19-anth-thread' })
      await streamCall(h.ctx, sid, { text: 'hello' })
      expect(calls).toBe(1)
    } finally {
      await h.close()
    }
  })

  it.skip('[未来放开 anthropic-messages 时启用] profile reasoning="high" inflates max_tokens (512 -> 16896) & drops temperature', async () => {
    const h = await createN19Harness((_req, res) => {
      writeAnthropicSSE(res, [
        { event: 'message_start', data: { type: 'message_start', message: { id: 'm_r', type: 'message', role: 'assistant', model: 'deepseek-v4.1-flash-1214', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } } },
        { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } } },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
        { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } } },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ])
    }, {
      providers: {
        'n19-anth-reason': {
          displayName: 'Anthropic With Profile Reasoning',
          apiKeyEnv: 'N19_KEY_ANTHROPIC',
          api: 'anthropic-messages',
          baseURL: 'https://anth-reason.n19.example',
          reasoning: 'high',
          models: [{ id: 'deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536, reasoningEfforts: { off: null, high: 'high' } }],
        },
      },
    })
    try {
      const sid = 'n19-future-anth-reason'
      await h.create(sid)
      await h.rpc(sid, { kind: 'optInChannel', providerId: 'n19-anth-reason', enabled: true, confirmPaid: true, price: { miss: 0.15, hit: 0.003, out: 0.6 } } as never)
      await h.rpc(sid, { kind: 'pick', value: 'n19-anth-reason' })
      await streamCall(h.ctx, sid, { text: 'hello', maxTokens: 512, temperature: 0.4 })
      const body = h.recorded.at(-1)!.body
      expect(body.max_tokens).toBe(512)
      expect(body.temperature).toBe(0.4)
      expect(body.thinking).toBeUndefined()
    } finally {
      await h.close()
    }
  })
})
