/** Which requests belong to one conversation. Field names as sent by Codex 0.180.0, Claude Code 2.1.358 and OpenCode 2.6.7. */
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { stopwatch } from '../../clock.ts'
import { done, frame, nanoMeter, ownerFixture } from './fixture.ts'

const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }]
type Ask = { headers?: Record<string, string>; system?: string; first?: string; ms?: number; until?: Promise<void>; tools?: object[] }

/** Two accounts that share no cache, `limit` seats each. `used` lists the account of every request, by name.
 * A request takes `ms`, or lasts `until` the test says so. */
async function rig(limit: number) {
  const used: Record<string, string[]> = {}, waited: Record<string, number> = {}, open = new Map<string, { took: () => number; until?: Promise<void> | undefined }>()
  const f = await ownerFixture({ limit, transport: async function* (request, target, admit) {
    if (!admit()) return
    const [name, ms, id] = String((request.messages as { content: string }[]).at(-1)!.content).split('|')
    ;(used[name!] ??= []).push(target.ep.id)
    const { took, until } = open.get(id!)!
    waited[name!] = took()
    await (until ?? sleep(Number(ms)))
    yield Buffer.from(frame({ content: 'ok' }) + done)
  } })
  const plan = f.lines.endpointPlan(), ep = plan.endpoints.find(e => e.id === 'nanoPlan')!
  for (const e of plan.endpoints) if (e !== ep) e.enabled = false
  f.profiles.second = { ...f.profiles.nanoPlan!, apiKeyEnv: 'TEST_second' }
  f.meters.second = nanoMeter(20, true)
  plan.groups.push({ ...plan.groups.find(g => g.id === ep.group)!, id: 'second' })
  plan.endpoints.push({ ...ep, id: 'second', group: 'second', providerRef: 'test-second' })
  f.lines.save(plan)
  for (const id of ['nanoPlan', 'second']) await f.lines.verify(id)
  const { token } = await f.issue('pi', 'openai-chat')
  const ask = async (name: string, { headers = {}, system = 'You are a coding agent', first = 'the same project notes', ms = 10, until, tools: set = tools }: Ask = {}) => {
    const id = String(open.size)
    open.set(id, { took: stopwatch(), until })
    const response = await fetch(f.baseUrl + '/v1/chat/completions', { method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ model: f.model, ...(set.length && { tools: set }), messages: [{ role: 'system', content: system },
        { role: 'user', content: first }, { role: 'user', content: [name, ms, id].join('|') }] }) })
    await response.text()
    expect(response.status).toBe(200)
  }
  return { f, ask, used, waited }
}
const moves = (list: string[]) => list.slice(1).filter((id, i) => id !== list[i]).length

const claude = (agent?: string) => ({ 'x-claude-code-session-id': 'a1b2c3d4-0000-4000-8000-000000000001', ...(agent && { 'x-claude-code-agent-id': agent }) })
const opencode = (own: string) => ({ 'x-opencode-session': 'ses_1', 'x-session-id': 'ses_1', 'x-opencode-session-id': own })
it.each([
  ['Claude Code', claude(), claude('agent-a'), claude('agent-b')],
  ['OpenCode', opencode('ses_1'), opencode('ses_2'), opencode('ses_3')],
])('lets parallel subagents of %s use a free account at once and keeps the main chat where it is', async (_, main, a, b) => {
  const { f, ask, used, waited } = await rig(2), end = Promise.withResolvers<void>(), last = Promise.withResolvers<void>()
  try {
    await ask('main', { headers: main })
    const home = used.main![0]!
    // Both seats of the main account are busy. The two subagents share prompt, tools and first text.
    const long = [ask('main', { headers: main, until: end.promise }), ask('sub0', { headers: a, system: 'You are a subagent', until: end.promise })]
    await vi.waitFor(() => expect([used.main?.length, used.sub0?.length]).toEqual([2, 1]))
    const sub1 = ask('sub1', { headers: b, system: 'You are a subagent', until: last.promise })
    await ask('sub2', { headers: b, system: 'You are a subagent' })
    last.resolve()
    await sub1
    expect(Math.max(waited.sub1!, waited.sub2!)).toBeLessThan(1000)
    end.resolve()
    await Promise.all(long)
    await ask('main', { headers: main })
    expect(used.main).toEqual([home, home, home])
  } finally { end.resolve(); last.resolve(); await f.close() }
})

it('does not let a title request move the chat it belongs to', async () => {
  const { f, ask, used } = await rig(1)
  try {
    const headers = opencode('ses_1')
    for (let n = 0; n < 5; n++) {
      const turn = ask('main', { headers, ms: 60 })
      await sleep(20)
      await Promise.all([turn, ask('title', { headers, system: 'Write a title', tools: [], ms: 100 })])
    }
    expect(new Set(used.title).size).toBeGreaterThan(0)
    expect(moves(used.main!)).toBe(0)
  } finally { await f.close() }
})

// Two windows in one project, or two subagents of one chat: the same prompt, tools and first text.
const codex = (id: string) => ({ 'session-id': id, 'thread-id': id })
it.each([
  ['Codex windows', codex('01890000-0000-7000-8000-000000000001'), codex('01890000-0000-7000-8000-000000000002')],
  ['Claude Code subagents', claude('agent-a'), claude('agent-b')],
  ['OpenCode subagents', opencode('ses_2'), opencode('ses_3')],
])('keeps two %s that look the same on their own accounts', async (_, first, second) => {
  const { f, ask, used, waited } = await rig(1)
  try {
    for (let n = 0; n < 6; n++) {
      const end = Promise.withResolvers<void>(), one = ask('one', { headers: first, until: end.promise })
      await vi.waitFor(() => expect(used.one).toHaveLength(n + 1), { interval: 5 })
      await ask('two', { headers: second }).finally(end.resolve)
      await one
      // Taken for the first one, it would wait for the account that one is using.
      expect(waited.two).toBeLessThan(1000)
    }
    expect([moves(used.one!), moves(used.two!)]).toEqual([0, 0])
    expect(used.one![0]).not.toBe(used.two![0])
  } finally { await f.close() }
})
