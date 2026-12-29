/** Connected-tool cache warming: scheduling, interactive recognition, compaction and seat priority. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TOOL_WARM } from '../../../subscription/gateway-warmer.ts'
import { createKeepWarmConfig } from '../../../subscription/host-runtime-helpers.ts'
import { FLASH_PRICE } from '../../../subscription/profiles/savings.ts'
import { meter, nanoMeter } from '../0617/owner/fixture.ts'
import { FAKE_CLOCK, GO, claude, codex, minute, pass, rest, rig, second, shorter, tools, using, type Message } from './tool-warm-fixture.ts'

vi.unmock('../../../subscription/profiles/cache-life.ts')
beforeEach(() => { vi.useFakeTimers(FAKE_CLOCK) })
afterEach(() => { vi.useRealTimers() })

using('reads an idle chat again after 30, 60 and 90 minutes, then lets it go', {}, async r => {
  await r.person('ses_a')
  expect(r.status()).toMatchObject({ sessions: 1, tools: { sessions: 1, warms: 0 } })
  await pass(5 * 60 * minute)
  expect(r.pings().map(r.since)).toEqual([30, 60, 90])
  expect(r.status()).toMatchObject({ sessions: 0, warms: 3, tools: { sessions: 0, warms: 3 } })
})

it('costs at most 15 % of reading the chat again', () => {
  // One of 80 caches was gone after 30 minutes, and about 270 tokens at the end are read in full every time.
  const n = TOOL_WARM.minTokens, ping = n * FLASH_PRICE.hit / FLASH_PRICE.miss + n / 80 + 270 + FLASH_PRICE.output / FLASH_PRICE.miss
  expect(TOOL_WARM.pings * ping).toBeLessThanOrEqual(0.15 * n)
  expect(GO * (TOOL_WARM.pings + 1)).toBeGreaterThanOrEqual(120 * minute)
})

using('sends what the tool sent last, byte for byte, asking for one token', { accounts: 3, sees: true }, async r => {
  const picture = 'data:image/png;base64,' + 'iVBORw0KGgo'.repeat(2000), c = r.chat('ses_a')
  await c.ask([{ type: 'text', text: '看一下这张图' }, { type: 'image_url', image_url: { url: picture } }])
  await pass(30 * second)
  await c.ask('and now?')
  const last = r.log.at(-1)!
  await pass(31 * minute)
  const [ping] = r.pings()
  expect(ping!.request).toEqual({ ...last.request, max_tokens: 1 })
  for (const part of ['messages', 'tools']) expect(JSON.stringify(ping!.request[part])).toBe(JSON.stringify(last.request[part]))
  expect(ping!.body).toContain(picture)
  expect([ping!.acct, ping!.session]).toEqual([last.acct, last.session])
  // The next question begins with exactly this text, on the same account.
  await pass(65 * minute)
  for (const id of ['go', 'go2', 'go3']) r.f.meters[id] = { ...meter(), windows: meter().windows!.map(w => ({ ...w, percent: id === last.acct ? 70 : 5 })) }
  for (const id of ['go', 'go2', 'go3']) await r.f.lines.verify(id)
  await r.chat('ses_new').ask('hello')
  expect(r.log.at(-1)!.acct).not.toBe(last.acct)
  await c.ask('I am back')
  const back = r.log.at(-1)!
  expect(JSON.stringify(back.request.messages).startsWith(JSON.stringify(ping!.request.messages).slice(0, -1))).toBe(true)
  expect([back.acct, back.session]).toEqual([last.acct, last.session])
})

it.each([
  ['Claude Code', claude('cli'), 1], ['Codex', codex({}), 1],
  ['claude -p', claude('sdk-cli'), 0], ['program-driven Claude SDK (sdk-ts)', claude('sdk-ts'), 0],
  ['a subagent of Claude Code', claude('cli', 'a25508dabdf5b1bcd'), 0],
  ['codex exec', codex({ turn_trigger: 'exec' }, 'codex_exec'), 0], ['a subagent of Codex', codex({ thread_source: 'subagent' }), 0],
  ['a title for Codex', codex({ thread_source: 'thread_title' }), 0],
  ['OpenCode (cannot tell run from full screen)', { 'user-agent': 'opencode/latest/2.6.7/cli', 'x-opencode-session': 'ses_oc' }, 0],
  ['a subagent of OpenCode', { 'user-agent': 'opencode/latest/2.6.7/cli', 'x-opencode-session': 'ses_1', 'x-opencode-session-id': 'ses_2' }, 0],
  ['unknown script without interactive user-agent', { 'x-session-id': 'ses_script' }, 0],
])('knows from the tool itself whether somebody can come back: %s', async (_, headers, sessions) => {
  const r = await rig()
  try {
    await r.person('x', { headers })
    expect(r.status().sessions).toBe(sessions)
    await pass(40 * minute)
    expect(r.pings()).toHaveLength(sessions)
  } finally { await r.close() }
})

using('skips recorded OpenCode run --continue and sdk-ts batch replays even after >10 s gaps', { tokens: 20_000 }, async r => {
  const oc = r.chat('oc', { headers: { 'user-agent': 'opencode/latest/2.6.7/cli', 'x-opencode-session': 'ses_ARzoUd' } })
  await oc.ask('SFTHI one shot')
  await pass(10_259, second)
  await oc.ask('SFTAGAIN shot two')
  const sdk = r.chat('sdk', { headers: claude('sdk-ts', undefined, '944b9900-0000-4000-8000-000000000001') })
  await sdk.ask('SFTHI app')
  await pass(11_736, second)
  await sdk.ask('SFTAGAIN app')
  expect(r.status().sessions).toBe(0)
  await pass(3 * 60 * minute)
  expect(r.pings()).toHaveLength(0)
})

using('leaves alone what asks only once, or asks again at once as a script does', {}, async r => {
  const once = r.chat('ses_once'), script = r.chat('ses_script')
  await once.ask('do this')
  for (let n = 0; n < 5; n++) { await script.ask('step ' + n); await pass(2 * second, second) }
  await pass(3 * 60 * minute)
  expect(r.pings()).toHaveLength(0)
})

using('does not take a tool that works for a long time for a person', {}, async r => {
  const messages: Message[] = [{ role: 'system', content: 'agent' }, { role: 'user', content: 'do it all' }]
  r.state.finish = 'tool_calls'
  for (let n = 1; n < 5; n++) {
    await r.send(messages, { headers: claude('cli') })
    messages.push({ role: 'assistant', content: null, tool_calls: [{ id: 'c' + n, type: 'function', function: { name: 'read', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'c' + n, content: 'text' })
    await pass(minute)
  }
  await pass(60 * minute)
  expect(r.pings()).toHaveLength(0)
})

using('tells apart two windows without an id of their own', {}, async r => {
  const none = { headers: claude('cli', undefined, '') }, first = 'the same project notes '.repeat(20)
  for (let n = 0; n < 4; n++) { await r.chat('', none).ask(first + n); await pass(minute) }
  for (const topic of ['red', 'blue', 'green']) {
    const old = r.chat('', none)
    old.messages.push({ role: 'user', content: first }, { role: 'assistant', content: 'ok' })
    for (let n = 0; n < 3; n++) old.messages.push({ role: 'user', content: topic + n }, { role: 'assistant', content: 'ok' })
    if (topic !== 'red') old.messages.push({ role: 'user', content: topic }, { role: 'assistant', content: 'ok' })
    if (topic === 'green') old.messages.push({ role: 'user', content: topic }, { role: 'assistant', content: 'ok' })
    await old.ask('go on')
    await pass(minute)
  }
  await pass(60 * minute)
  expect(r.pings()).toHaveLength(0)
  const c = r.chat('', none)
  await c.ask(first)
  await pass(30 * second)
  await c.ask('and this?')
  await pass(31 * minute)
  expect(r.pings()).toHaveLength(1)
})

using('leaves short chats and providers nobody measured alone', { tokens: TOOL_WARM.minTokens - 1 }, async r => {
  await r.person('ses_a')
  expect(r.status().sessions).toBe(0)
  const plan = r.f.lines.endpointPlan()
  for (const e of plan.endpoints) e.enabled = e.id === 'nanoPlan'
  r.f.meters.nanoPlan = nanoMeter(20, true)
  r.f.lines.save(plan)
  await r.f.lines.verify('nanoPlan')
  r.state.tokens = 100_000
  await r.person('ses_b')
  expect(r.log.at(-1)!.acct).toBe('nanoPlan')
  expect(r.status().sessions).toBe(0)
  await pass(60 * minute)
  expect(r.pings()).toHaveLength(0)
})

it.each([['by its words', {}, tools], ['by what Codex says', codex({ request_kind: 'compaction' }), []]])(
  'forgets a chat that was replaced by a summary, and knows the person still: %s', async (_, headers, set) => {
  const r = await rig()
  try {
    const own = headers && 'thread-id' in headers ? codex({}) : claude('cli')
    const c = await r.person('ses_a', { headers: own })
    await c.ask('thread-id' in headers ? 'Shorten this' : shorter, { headers: { ...own, ...headers }, tools: set })
    expect(r.status().sessions).toBe(0)
    await pass(60 * minute)
    expect(r.pings()).toHaveLength(0)
    await r.chat('ses_a', { headers: own }).ask('Summary: all is well. Go on')
    await pass(31 * minute)
    expect(r.pings()).toHaveLength(1)
  } finally { await r.close() }
})

using('forgets an unnamed chat when compaction drops the tools list, and clears ambiguous unnamed chats without touching named ones', {}, async r => {
  const noId = { headers: claude('cli', undefined, '') }
  const c = await r.person('', noId)
  expect(r.status().sessions).toBe(1)
  await c.ask(shorter, { ...noId, tools: [] })
  expect(r.status().sessions).toBe(0)
  await pass(60 * minute)
  expect(r.pings()).toHaveLength(0)

  // Ambiguous unnamed compaction (rewritten messages) clears unnamed chat in same scope, keeps named chat intact.
  await r.person('ses_named')
  await r.person('', noId)
  expect(r.status().sessions).toBe(2)
  await r.send([{ role: 'system', content: 'rewritten' }, { role: 'user', content: shorter }], { ...noId, tools: [] })
  expect(r.status().sessions).toBe(1)
  await pass(31 * minute)
  expect(r.pings()).toHaveLength(1)
  expect(r.pings()[0]!.body).toContain('first question')
})

using('does not let a known-only unnamed chat mask compaction of another unnamed warmed chat', {}, async r => {
  const otherClient = await r.f.issue('pi', 'openai-chat')
  const noId = { headers: claude('cli', undefined, '') }
  const writeTool = [{ type: 'function', function: { name: 'write', description: 'Writes a file', parameters: { type: 'object' } } }]
  // Chat A (unnamed, warmed) + Named chat + Other scope unnamed chat.
  const a = r.chat('', noId)
  expect(await a.ask('Start project A')).toBe(200)
  await pass(15 * second)
  expect(await a.ask('go on')).toBe(200)
  await r.person('ses_keep')
  await r.person('', { ...noId, token: otherClient.token })
  expect(r.status().sessions).toBe(3)
  // Chat B (unnamed, different tools, single turn -> only in `known`, NOT warmed).
  expect(await r.send([{ role: 'user', content: 'go on' }], { ...noId, tools: writeTool })).toMatchObject({ status: 200 })
  // Chat A compacts with truncated history (`go on`, `ok`, compaction prompt) & no tools.
  // Must NOT stop early just because B's 1-msg `known` record matched: A must be cleared while named & other scope stay.
  expect(await r.send([
    { role: 'user', content: 'go on' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: shorter },
  ], { ...noId, tools: [] })).toMatchObject({ status: 200 })
  expect(r.status().sessions).toBe(2)
  await pass(31 * minute)
  expect(r.pings()).toHaveLength(2)
  for (const p of r.pings()) expect(p.body).not.toContain('Start project A')
})

using('does not let a late answer resurrect pre-compaction context or overwrite a newer turn', {}, async r => {
  const c = await r.person('ses_a')
  const slow1 = Promise.withResolvers<void>()
  r.state.slowByText.set('slow-before-compact', slow1.promise)
  const late = c.ask('slow-before-compact')
  await rest(20)
  await r.chat('ses_a').ask(shorter)
  expect(r.status().sessions).toBe(0)
  slow1.resolve()
  await late
  expect(r.status().sessions).toBe(0)
  await pass(60 * minute)
  expect(r.pings()).toHaveLength(0)

  const c2 = await r.person('ses_b')
  const slowOld = Promise.withResolvers<void>()
  r.state.slowByText.set('older-concurrent', slowOld.promise)
  const tOld = c2.ask('older-concurrent')
  await rest(20)
  const newer = r.chat('ses_b')
  expect(await newer.ask('newer-concurrent')).toBe(200)
  slowOld.resolve()
  await tOld
  await pass(31 * minute)
  const [ping] = r.pings()
  expect(ping?.body).toContain('newer-concurrent')
  expect(ping?.body).not.toContain('older-concurrent')
})

using('a title written in the middle of a chat changes nothing', {}, async r => {
  const c = await r.person('ses_a'), last = r.log.at(-1)!
  await pass(5 * minute)
  expect(await r.chat('ses_a').ask('Write a title for this chat', { tools: [] })).toBe(200)
  await pass(26 * minute)
  expect(r.pings().map(p => [JSON.stringify(p.request.messages), Math.round((p.at - last.at) / minute)])).toEqual([[JSON.stringify(last.request.messages), 30]])
  expect(c.messages).toHaveLength(5)
})

using('stops queued, pre-send and in-flight pings on shared OFF and brief OFF->100ms->ON, keeping local unsaved OFF', { sharedWarm: true }, async r => {
  const peerWarm = createKeepWarmConfig(r.f.root, r.warmDir)
  const sleepReal = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

  // 1. Queued: brief OFF then 100 ms later ON -> old chat wiped (0 pings), only new chat warms.
  await r.person('ses_q_brief')
  expect(r.status().sessions).toBe(1)
  peerWarm.saveKeepWarm(false)
  vi.advanceTimersByTime(100)
  peerWarm.saveKeepWarm(true)
  await pass(95 * minute)
  expect(r.pings()).toHaveLength(0)
  expect(r.status().sessions).toBe(0)
  await r.person('ses_after_on')
  await pass(31 * minute)
  expect(r.pings()).toHaveLength(1)
  expect(r.pings()[0]!.body).toContain('first question')

  // 2. Pre-send (took seat, waiting before admit): brief OFF then 100 ms later ON -> admit rejects, seat returned.
  await r.person('ses_pre_brief')
  const gate = Promise.withResolvers<void>()
  r.state.wait = gate.promise
  await pass(30 * minute + 15 * second)
  expect(r.f.lines.seatsOut()).toBe(1)
  peerWarm.saveKeepWarm(false)
  vi.advanceTimersByTime(100)
  peerWarm.saveKeepWarm(true)
  gate.resolve()
  r.state.wait = undefined
  await rest(10)
  expect(r.pings()).toHaveLength(1)
  expect(r.f.lines.seatsOut()).toBe(0)

  // 3. In-flight: brief OFF then 100 ms later ON -> watchFile sees offEpoch change, aborts stream & frees seat within 1.2 s.
  await r.person('ses_flight_brief')
  r.state.hold = new Promise(() => {})
  await pass(30 * minute + 15 * second)
  const inFlight = r.pings().at(-1)!
  expect(r.f.lines.seatsOut()).toBe(1)
  vi.useRealTimers()
  peerWarm.saveKeepWarm(false)
  await sleepReal(100)
  peerWarm.saveKeepWarm(true)
  await vi.waitFor(() => expect(inFlight.signal.aborted).toBe(true), 1200)
  await vi.waitFor(() => expect(r.f.lines.seatsOut()).toBe(0), 1200)
  expect(r.status().sessions).toBe(0)
  r.state.hold = undefined

  // 4. Local unsaved OFF still wins even when shared file says ON.
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 28, 16), toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  peerWarm.saveKeepWarm(true)
  r.state.on = false
  await r.person('ses_local_off')
  await pass(40 * minute)
  expect(r.pings()).toHaveLength(2)
})

using('gives the seat back at once when a tool speaks, and never resends a ping already sent', { limit: 1 }, async r => {
  await r.person('ses_a')
  r.state.hold = new Promise(() => {})
  await pass(30 * minute + 15 * second)
  expect(r.pings()).toHaveLength(1)
  expect(r.f.lines.seatsOut()).toBe(1)
  const asked = r.chat('ses_b').ask('hello')
  expect(await Promise.race([asked, rest(400).then(() => 'waits')])).toBe(200)
  expect(r.settled.filter(s => s.warm).map(s => s.state)).toEqual(['cancelled'])
  r.state.hold = undefined
  await pass(60 * minute)
  expect(r.pings()).toHaveLength(1)
  expect(r.status().sessions).toBe(0)
})

using('does not let a second due warm grab the seat while a real image request waits for sight', { limit: 1, sees: true }, async r => {
  let sightGate: PromiseWithResolvers<void> | undefined
  const r2 = await rig({ limit: 1, sees: true, readSight: () => sightGate?.promise })
  try {
    await r2.person('ses_a')
    await r2.person('ses_b')
    r2.state.hold = new Promise(() => {})
    await pass(30 * minute + 15 * second)
    expect(r2.pings()).toHaveLength(1)
    expect(r2.f.lines.seatsOut()).toBe(1)
    sightGate = Promise.withResolvers<void>()
    const pic = 'data:image/png;base64,' + 'iVBORw0KGgo'.repeat(20)
    const realReq = r2.chat('ses_c').ask([{ type: 'text', text: 'see' }, { type: 'image_url', image_url: { url: pic } }])
    await rest(40)
    expect(r2.pings()).toHaveLength(1)
    expect(r2.f.lines.seatsOut()).toBe(0)
    sightGate.resolve()
    expect(await Promise.race([realReq, rest(400).then(() => 'waits')])).toBe(200)
    expect(r2.pings()).toHaveLength(1)
  } finally { await r2.close() }
  expect(r.pings()).toHaveLength(0)
})

using('a chat that is being answered gets no ping', {}, async r => {
  const c = await r.person('ses_a'), answer = Promise.withResolvers<void>()
  await pass(29 * minute)
  r.state.slow = answer.promise
  const asking = c.ask('third question')
  await pass(4 * minute, second * 10)
  expect(r.pings()).toHaveLength(0)
  r.state.slow = undefined
  answer.resolve()
  await pass(30 * second)
  await asking
  await pass(29 * minute)
  expect(r.pings()).toHaveLength(0)
  await pass(2 * minute)
  expect(r.pings()).toHaveLength(1)
})

it.each([['a chat', { primary: true }], ['a background task', { background: true }]])('gives the seat to the desktop: %s', async (_, how) => {
  const r = await rig({ limit: 1 })
  try {
    await r.person('ses_a')
    r.state.hold = new Promise(() => {})
    await pass(30 * minute + 15 * second)
    expect(r.f.lines.seatsOut()).toBe(1)
    const asked = r.f.lines.acquire('main', new AbortController().signal, undefined, undefined, { ...how, subscriptionOnly: true })
    await rest()
    const seat = await Promise.race([asked, rest(20).then(() => undefined)])
    expect(seat?.endpointId).toBe('go')
    seat!.finish({ state: 'unsent' })
    expect(r.settled.filter(s => s.warm).map(s => s.state)).toEqual(['cancelled'])
  } finally { await r.close() }
})

using('takes no seat while the desktop waits for one or uses them all', { limit: 1 }, async r => {
  await r.person('ses_a')
  await pass(29 * minute)
  const seat = await r.f.lines.acquire('main', new AbortController().signal, undefined, undefined, { primary: true, subscriptionOnly: true })
  await pass(3 * minute)
  expect(r.pings()).toHaveLength(0)
  seat.finish({ state: 'unsent' })
  await pass(10 * minute)
  expect(r.pings()).toHaveLength(1)
})
