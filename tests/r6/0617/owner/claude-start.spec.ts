/** What Claude Code 2.1.358 sends first to a model name it does not know: a system message inside the conversation and
 * adaptive thinking, whatever its settings say. A refusal costs it a round trip, and one it does not understand ends the session. */
import { expect, it } from 'vitest'
import { toChatRequest } from '../../../../subscription/gateway-request.ts'
import type { GatewayBinding } from '../../../../subscription/gateway-routes.ts'
import { decodeMessagesRequest } from '../../../../subscription/harness/anthropic-messages.mjs'
import type { GatewayTurn } from '../../../../subscription/harness/gateway-server.mjs'
import { checkModelControls } from '../../../../subscription/harness/model-controls.mjs'
import { getCatalogProfile } from '../../../../subscription/profiles/catalog-0615.mjs'
import { describeModel, FLASH_PUBLIC } from '../../../../subscription/profiles/gateway-policy.ts'
import { ownerFixture } from './fixture.ts'

const cache_control = { type: 'ephemeral' }, betas = ['claude-code-20250219', 'effort-2025-11-24']
const text = (value: string) => ({ type: 'text', text: value })
const question = { role: 'user', content: [text('<system-reminder>\nToday.\n</system-reminder>\n'), { ...text('MAIN'), cache_control }] }
const late = { role: 'system', content: 'The skills you can use.' }
const reminder = '<system-reminder>\nThe skills you can use.\n</system-reminder>\n'
const step = [
  { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'true' } }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'done', cache_control }] },
]
const start = {
  max_tokens: 8000, system: [text('Rules')], tools: [{ name: 'Bash', input_schema: { type: 'object' } }],
  thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, messages: [question, late],
}
const go = getCatalogProfile('go')!
function send(id: string, target: string, body: object) {
  const row = { product: go, target: { model: target }, contextWindow: undefined, maxOutputTokens: undefined,
    ...(id !== FLASH_PUBLIC && { model: id }) }
  const { turn } = checkModelControls(decodeMessagesRequest({ model: id, ...start, ...body }), describeModel(id, [row], ['messages']))
  return toChatRequest(turn as unknown as GatewayTurn, { ...row, id } as unknown as GatewayBinding) as Record<string, any>
}
const flash = (body = {}) => send(FLASH_PUBLIC, 'deepseek-v4.1-flash', { betas, ...body })

it('answers the first request of Claude Code instead of refusing it', async () => {
  const f = await ownerFixture()
  try {
    const { token } = await f.issue('claude-code', 'anthropic-messages')
    for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
      const { max_tokens, output_config, ...count } = start
      const res = await f.post(token, { ...(path.endsWith('s') && !path.endsWith('tokens') ? start : count), betas }, path)
      expect(await res.text()).not.toContain('UNSUPPORTED')
      expect(res.status).toBe(200)
    }
    expect(f.sent).toHaveLength(1)
    expect(f.sent[0]).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'high' })
  } finally { await f.close() }
})

it('puts a later system message into the user message it follows, where the cached conversation never changes', () => {
  const first = flash().messages
  expect(first).toEqual([{ role: 'system', content: 'Rules' },
    { role: 'user', content: reminder + '<system-reminder>\nToday.\n</system-reminder>\nMAIN' }])
  const more = { role: 'system', content: [{ ...text('One'), cache_control }, text('Two')] }
  const second = flash({ messages: [question, late, ...step, more, { ...late, content: 'Three' }] }).messages
  expect(second.slice(0, 2)).toEqual(first)
  expect(second.slice(3)).toEqual([{ role: 'tool', tool_call_id: 'c1', content: 'done' },
    { role: 'user', content: ['One', 'Two', 'Three'].map(t => reminder.replace('The skills you can use.', t)).join('') }])
})

it('takes system messages only behind a user message, as the original service does', () => {
  for (const messages of [[late, question], [question, step[0], late, step[1]], [question, { role: 'assistant', content: 'ok' }, late]])
    expect(() => flash({ messages })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_SYSTEM_ROLE', status: 400 }))
  expect(() => flash({ messages: [question, { role: 'system', content: [{ type: 'tool_removal' }] }] })).toThrow('INVALID_SYSTEM')
})

it('works with a model that cannot think: only the effort is refused, in the words Claude Code acts on', () => {
  const kimi = (body = {}) => send('kimi-k2.5', 'kimi-k2.5', body)
  for (const body of [{ betas }, { betas: betas.slice(0, 1) }])
    expect(() => kimi(body)).toThrow(expect.objectContaining({ param: 'output_config.effort' }))
  const request = kimi({ betas: betas.slice(0, 1), output_config: undefined })
  expect(request).not.toHaveProperty('thinking')
  expect(request).not.toHaveProperty('reasoning_effort')
  expect(() => kimi({ betas: [], output_config: undefined, thinking: { type: 'enabled', budget_tokens: 2048 } }))
    .toThrow(expect.objectContaining({ param: 'thinking.type.enabled' }))
})
