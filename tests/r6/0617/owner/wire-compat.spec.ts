import { describe, expect, it } from 'vitest'
import { chatEvents } from '../../../../subscription/gateway-events.ts'
import { toChatRequest } from '../../../../subscription/gateway-request.ts'
import type { GatewayBinding } from '../../../../subscription/gateway-routes.ts'
import { decodeMessagesRequest } from '../../../../subscription/harness/anthropic-messages.mjs'
import { checkModelControls } from '../../../../subscription/harness/model-controls.mjs'
import { decodeChatRequest } from '../../../../subscription/harness/openai-chat.mjs'
import { decodeResponsesRequest } from '../../../../subscription/harness/openai-responses.mjs'
import type { GatewayTurn } from '../../../../subscription/harness/gateway-server.mjs'
import type { Event } from '../../../../subscription/harness/harness-port.js'
import { getCatalogProfile } from '../../../../subscription/profiles/catalog-0615.mjs'
import { describeModel, FLASH_PUBLIC } from '../../../../subscription/profiles/gateway-policy.ts'
import { done, frame, ownerFixture } from './fixture.ts'

const go = getCatalogProfile('go')!
const nano = getCatalogProfile('nanogpt-subscription')!
const mimo = getCatalogProfile('mimo-cn-personal')!
const allWires = ['chat', 'responses', 'messages', 'gemini'] as const

const bindingOf = (product: typeof go, targetModel: string, id = targetModel): GatewayBinding => ({
  product, id, model: id === FLASH_PUBLIC ? undefined : id,
  target: { route: product.id, ref: product.defaultProvider, model: targetModel, baseURL: product.exactBases[0]!, api: product.api },
} as unknown as GatewayBinding)

async function collect(raw: string, wire: 'chat' | 'responses' | 'messages' | 'gemini' = 'chat') {
  async function* chunks() { yield Buffer.from(raw) }
  const out: Event[] = []
  for await (const event of chatEvents(chunks(), wire, 'req')) out.push(event)
  return out
}

describe('0.6.17 wire compatibility regressions (P1-1, P2-1, P2-6)', () => {
  it('P1-1: keeps Responses instructions at index 0 across multi-turn tool and text continuations', async () => {
    const sent: Record<string, unknown>[] = []
    const f = await ownerFixture({
      transport: async function* (req, _, admit) {
        if (!admit()) return
        sent.push(req)
        if (sent.length === 1) {
          yield Buffer.from(frame({ reasoning_content: 'check a' })
            + frame({ tool_calls: [{ index: 0, id: 'call_a', function: { name: 'read', arguments: '{"path":"a"}' } }] }, 'tool_calls')
            + 'data: [DONE]\n\n')
        } else if (sent.length === 2) {
          yield Buffer.from(frame({ content: 'Found main.' }) + done)
        } else {
          yield Buffer.from(frame({ content: 'Summary ok.' }) + done)
        }
      },
    })
    try {
      const { token } = await f.issue('codex-cli', 'openai-responses')
      const ask = (body: object) => f.post(token, body, '/v1/responses')
      const tools = [{ type: 'function', name: 'read', parameters: { type: 'object' } }]
      const r1 = await ask({ instructions: 'Turn 1 sys', input: 'read a', tools })
      expect(r1.status).toBe(200)
      const first = await r1.json() as { id: string }

      const r2 = await ask({
        previous_response_id: first.id, instructions: 'Turn 2 sys', tools,
        input: [{ type: 'function_call_output', call_id: 'call_a', output: 'main' }],
      })
      expect(r2.status).toBe(200)
      const second = await r2.json() as { id: string }
      expect(sent[1]!.messages).toEqual([
        { role: 'system', content: 'Turn 2 sys' },
        { role: 'user', content: 'read a' },
        { role: 'assistant', reasoning_content: 'check a', content: null, tool_calls: [
          { id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } },
        ] },
        { role: 'tool', tool_call_id: 'call_a', content: 'main' },
      ])

      const r3 = await ask({ previous_response_id: second.id, instructions: 'Turn 3 sys', input: 'summarize' })
      expect(r3.status).toBe(200)
      expect(sent[2]!.messages).toEqual([
        { role: 'system', content: 'Turn 3 sys' },
        { role: 'user', content: 'read a' },
        { role: 'assistant', reasoning_content: 'check a', content: null, tool_calls: [
          { id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } },
        ] },
        { role: 'tool', tool_call_id: 'call_a', content: 'main' },
        { role: 'assistant', content: 'Found main.' },
        { role: 'user', content: 'summarize' },
      ])
    } finally { await f.close() }
  })

  it('P2-1: merges stateless Responses reasoning, text and parallel function_call items into one assistant message', () => {
    const turn = decodeResponsesRequest({
      model: FLASH_PUBLIC, store: false,
      input: [
        { role: 'user', content: 'check two files' },
        { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Need both files' }] },
        { role: 'assistant', content: [{ type: 'output_text', text: 'Checking...' }] },
        { type: 'function_call', call_id: 'c1', name: 'read', arguments: '{"path":"a"}' },
        { type: 'function_call', call_id: 'c2', name: 'read', arguments: '{"path":"b"}' },
        { type: 'function_call_output', call_id: 'c1', output: 'A' },
        { type: 'function_call_output', call_id: 'c2', output: 'B' },
      ],
    }) as unknown as GatewayTurn
    const binding = bindingOf(go, 'deepseek-v4.1-flash', FLASH_PUBLIC)
    const withReplay = toChatRequest(turn, binding)
    expect(withReplay.messages).toEqual([
      { role: 'user', content: 'check two files' },
      {
        role: 'assistant', content: 'Checking...', reasoning_content: 'Need both files',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } },
          { id: 'c2', type: 'function', function: { name: 'read', arguments: '{"path":"b"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'A' },
      { role: 'tool', tool_call_id: 'c2', content: 'B' },
    ])
  })

  it('P2-6: computes capabilities per (product, model) for Go non-Flash, Go Flash and MiMo', () => {
    const goNonFlash = describeModel('kimi-k2.5', [{ product: go, model: 'kimi-k2.5', target: { model: 'kimi-k2.5' },
      contextWindow: 128_000, maxOutputTokens: 8192 }], [...allWires])
    expect(goNonFlash.capabilities).toMatchObject({ reasoning: false, json_object: true, json_schema: false })
    expect(goNonFlash.policy?.messages).toMatchObject({ allowedBetas: [], strictSchema: false, responseFormats: ['json_object'] })
    expect(goNonFlash.policy?.chat?.reasoningField).toBeUndefined()

    const goFlash = describeModel(FLASH_PUBLIC, [{ product: go, target: { model: 'deepseek-v4.1-flash' },
      contextWindow: 1_000_000, maxOutputTokens: 384_000 }], [...allWires])
    expect(goFlash.capabilities).toMatchObject({ reasoning: true, json_schema: true })
    expect(goFlash.policy?.messages?.allowedBetas).toContain('effort-2025-11-24')
    expect(goFlash.policy?.messages?.allowedBetas).toContain('interleaved-thinking-2025-05-14')
    expect(goFlash.policy?.chat?.thinkingModes).toContain('high')
    expect(checkModelControls(decodeMessagesRequest({
      model: FLASH_PUBLIC, max_tokens: 4096, messages: [{ role: 'user', content: 'hi' }],
      thinking: { type: 'enabled', budget_tokens: 2048 }, output_config: { effort: 'high' },
    }, { headers: { 'anthropic-beta': 'interleaved-thinking-2025-05-14,effort-2025-11-24' } }), goFlash).turn.model).toBe(FLASH_PUBLIC)

    for (const id of ['mimo-v2.6-flash', 'mimo-v2.6-pro', 'mimo-v2.6-pro-ultraspeed']) {
      const desc = describeModel(id, [{ product: mimo, model: id, target: { model: id },
        contextWindow: 1_048_576, maxOutputTokens: 131_072 }], [...allWires])
      expect(desc.capabilities).toMatchObject({ reasoning: true, json_object: true, json_schema: true })
      expect(desc.policy?.chat).toMatchObject({ strictSchema: true, reasoningField: 'reasoning_content' })
      expect(desc.policy?.messages?.allowedBetas).not.toContain('effort-2025-11-24')
      expect(desc.policy?.messages?.allowedBetas).toContain('interleaved-thinking-2025-05-14')
      expect(() => checkModelControls(decodeChatRequest({ model: id, messages: [{ role: 'user', content: 'hi' }],
        reasoning_effort: 'high' }), desc)).toThrow('UNSUPPORTED_REASONING')
      expect(checkModelControls(decodeMessagesRequest({ model: id, max_tokens: 4096,
        messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'enabled', budget_tokens: 1024 } },
      { headers: { 'anthropic-beta': 'interleaved-thinking-2025-05-14' } }), desc).turn.model).toBe(id)
    }
  })

  it('P2-6: strips Anthropic budget_tokens for Chat completions and preserves Flash reasoning_effort', () => {
    const msgTurn = decodeMessagesRequest({
      model: FLASH_PUBLIC, max_tokens: 4096, messages: [{ role: 'user', content: 'hi' }],
      thinking: { type: 'enabled', budget_tokens: 2048 },
    }) as unknown as GatewayTurn
    for (const binding of [bindingOf(go, 'deepseek-v4.1-flash', FLASH_PUBLIC), bindingOf(mimo, 'mimo-v2.6-flash')]) {
      const out = toChatRequest(msgTurn, binding)
      expect(out.thinking).toEqual({ type: 'enabled' })
      expect(out.reasoning_effort).toBeUndefined()
    }

    const effortTurn = decodeChatRequest({
      model: FLASH_PUBLIC, messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high',
    }) as unknown as GatewayTurn
    const goOut = toChatRequest(effortTurn, bindingOf(go, 'deepseek-v4.1-flash', FLASH_PUBLIC))
    expect(goOut.reasoning_effort).toBe('high')
    expect(goOut.thinking).toEqual({ type: 'enabled' })
    const nanoOut = toChatRequest(effortTurn, bindingOf(nano, 'deepseek/deepseek-v4.1-flash-1214', FLASH_PUBLIC))
    expect(nanoOut.reasoning_effort).toBe('high')
    const mimoOut = toChatRequest(effortTurn, bindingOf(mimo, 'mimo-v2.6-flash'))
    expect(mimoOut.reasoning_effort).toBeUndefined()
  })

  it('P2-6: handles empty zero-arg tool args, empty finish_reason and choices-omitted usage chunks', async () => {
    const emptyArgs = frame({ tool_calls: [{ index: 0, id: 'c0', function: { name: 'now', arguments: '' } }] }, '')
      + frame({}, 'tool_calls') + 'data: {"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\ndata: [DONE]\n\n'
    const events = await collect(emptyArgs, 'chat')
    expect(events.some(e => e.kind === 'delta' && e.field === 'args' && e.data === '{}')).toBe(true)
    expect(events.some(e => e.kind === 'usage' && e.usage.input === 12 && e.usage.output === 3)).toBe(true)
    expect(events.at(-1)).toEqual({ kind: 'finish', reason: 'tool' })

    const emptyFinish = frame({ content: 'hello' }, '') + frame({}, 'stop')
      + 'data: {"usage":{"prompt_tokens":4,"completion_tokens":1}}\n\ndata: [DONE]\n\n'
    expect((await collect(emptyFinish, 'chat')).at(-1)).toEqual({ kind: 'finish', reason: 'stop' })

    const truncatedOnLength = frame({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'f', arguments: '{"a":' } }] }, 'length')
      + 'data: [DONE]\n\n'
    expect((await collect(truncatedOnLength, 'chat')).at(-1)).toEqual({ kind: 'finish', reason: 'length' })

    for (const bad of [
      frame({ tool_calls: [{ index: 0, id: 'c2', function: { name: 'f', arguments: '{' } }] }, 'tool_calls') + 'data: [DONE]\n\n',
      frame({ tool_calls: [{ index: 0, id: 'c3', function: { name: 'f', arguments: '[]' } }] }, 'tool_calls') + 'data: [DONE]\n\n',
      'data: {}\n\ndata: [DONE]\n\n',
    ]) await expect(collect(bad, 'chat')).rejects.toThrow('INVALID_UPSTREAM_STREAM')

    const f = await ownerFixture({
      transport: async function* (_, __, admit) {
        if (!admit()) return
        yield Buffer.from(emptyArgs)
      },
    })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      const res = await f.post(token, { tools: [{ type: 'function', function: { name: 'now', parameters: { type: 'object' } } }] })
      expect(res.status).toBe(200)
      const payload = await res.json() as { choices: { message: { tool_calls: { function: { arguments: string } }[] } }[] }
      expect(payload.choices[0]!.message.tool_calls[0]!.function.arguments).toBe('{}')
    } finally { await f.close() }
  })
})
