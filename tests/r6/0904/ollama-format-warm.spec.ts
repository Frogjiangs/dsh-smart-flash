/** A chat that lives on Ollama asks once for JSON, which only Go returns. Go must not be kept warm for it, and the chat stays. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FAKE_CLOCK, minute, pass, rig, second, tools } from '../0902/tool-warm-fixture.ts'

vi.unmock('../../../subscription/profiles/cache-life.ts')
beforeEach(() => { vi.useFakeTimers(FAKE_CLOCK) })
afterEach(() => { vi.useRealTimers() })

it.each([['Ollama', 0], ['Go', 3]] as const)('keeps a chat of %s where it is, with %i pings to Go', async (home, pings) => {
  const r = await rig()
  try {
    Object.defineProperty(r.f.meters, 'ollama', { get: () => ({ checkedAt: Date.now(), eligible: true, includedUsd: 10, resetsAt: new Date(Date.now() + 86_400_000).toISOString() }) })
    const use = async (...ids: string[]) => {
      const plan = r.f.lines.endpointPlan()
      for (const ep of plan.endpoints) ep.enabled = ids.includes(ep.id)
      r.f.lines.save(plan)
      for (const id of ids) await r.f.lines.verify(id)
      await r.f.command({ kind: 'setGatewayMeteredPools', allow: true })
    }
    await use(home.toLowerCase())
    const chat = await r.person('ses_a')
    await use('go', 'ollama')
    const went = () => r.log.filter(s => !s.ping).map(s => s.acct)
    await pass(30 * second)
    expect(await chat.ask('third question')).toBe(200)
    expect(new Set(went())).toEqual(new Set([home.toLowerCase()]))

    await pass(30 * second)
    const reply = await fetch(`http://127.0.0.1:${(await r.f.command({ kind: 'gatewayStatus' })).port}/v1/chat/completions`, { method: 'POST',
      headers: { authorization: 'Bearer ' + r.issued.token, 'content-type': 'application/json', 'user-agent': 'claude-cli/2.1.358 (external, cli)', 'x-claude-code-session-id': 'ses_a' },
      body: JSON.stringify({ model: r.f.model, tools, messages: [...chat.messages, { role: 'user', content: 'as JSON' }], response_format: { type: 'json_object' } }) })
    expect([reply.status, await reply.text()]).toEqual([200, expect.any(String)])
    expect(went().at(-1)).toBe('go')
    await pass(5 * minute)
    if (home === 'Ollama') {
      expect(await chat.ask('fourth question')).toBe(200)
      expect(went().at(-1)).toBe('ollama')
    }
    await pass(3 * 60 * minute)
    expect(r.pings().map(s => s.acct)).toEqual(Array(pings).fill('go'))
  } finally { await r.close() }
}, 60_000)
