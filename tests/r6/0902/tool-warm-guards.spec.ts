/** Connected-tool cache warming: stop guards, shared switch epochs, deadlines, failures, memory budget and cost accounting. */
import { mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { encodeRequest } from '../../../subscription/gateway-transport.ts'
import { TOOL_WARM } from '../../../subscription/gateway-warmer.ts'
import { createKeepWarmConfig } from '../../../subscription/host-runtime-helpers.ts'
import { FLASH_PRICE } from '../../../subscription/profiles/savings.ts'
import { createSavings } from '../../../subscription/savings.ts'
import { meter } from '../0617/owner/fixture.ts'
import { FAKE_CLOCK, claude, minute, pass, rest, rig, second, using, type Rig } from './tool-warm-fixture.ts'

vi.unmock('../../../subscription/profiles/cache-life.ts')
beforeEach(() => { vi.useFakeTimers(FAKE_CLOCK) })
afterEach(() => { vi.useRealTimers() })

type Stop = (r: Rig) => unknown
const stops: [string, Stop][] = [
  ['the switch', r => { r.state.on = false; r.f.owner.warmSwitched() }],
  ['the gateway switched off', r => r.f.command({ kind: 'setGatewayEnabled', enabled: false })],
  ['the tool disconnected', r => r.f.command({ kind: 'gatewayRevokeClient', clientId: r.issued.clientId })],
  ['its token replaced', async r => { await r.f.command({ kind: 'gatewayRotateClient', clientId: r.issued.clientId }) }],
  ['the account switched off', r => { const plan = r.f.lines.endpointPlan(); plan.endpoints.find(e => e.id === 'go')!.enabled = false; r.f.lines.save(plan) }],
  ['the confirmation taken back', r => r.f.command({ kind: 'setGatewayMeteredPools', allow: false })],
  ['another key', r => { r.f.keys.TEST_go = 'another-key-of-the-user'; r.f.lines.accountsChanged('TEST_go'); return pass(minute) }],
  ['DSH closing', r => { r.f.end.abort() }],
]
it.each(stops)('stops for good, waiting or under way: %s', async (_, stop) => {
  for (const midway of [false, true]) {
    const r = await rig()
    try {
      await r.person('ses_a')
      if (midway) r.state.hold = new Promise(() => {})
      await pass(midway ? 30 * minute + 15 * second : 10 * minute)
      expect(r.pings()).toHaveLength(midway ? 1 : 0)
      expect(r.f.lines.seatsOut()).toBe(midway ? 1 : 0)
      await stop(r)
      await rest(20)
      expect(r.f.lines.seatsOut()).toBe(0)
      expect(r.status().sessions).toBe(0)
      r.state.hold = undefined
      r.state.on = true
      await pass(3 * 60 * minute, minute)
      expect(r.pings()).toHaveLength(midway ? 1 : 0)
    } finally { await r.close() }
  }
})

using('sends nothing with a key that nobody confirmed, even if DSH never said it changed', {}, async r => {
  await r.person('ses_a')
  r.f.keys.TEST_go = 'another-key-of-the-user'
  await pass(3 * 60 * minute)
  expect(r.pings()).toHaveLength(0)
})

using('nothing is sent when one of these happens between taking the seat and sending', {}, async r => {
  for (const act of [() => { r.state.on = false }, () => { r.f.meters.go = { ...meter(), windows: meter().windows!.map(w => ({ ...w, percent: 97 })) }; return r.f.lines.verify('go') }]) {
    r.state.on = true
    r.f.meters.go = meter()
    await r.f.lines.verify('go')
    await r.person('ses_a')
    const gate = Promise.withResolvers<void>()
    r.state.wait = gate.promise
    await pass(30 * minute + 15 * second)
    expect(r.f.lines.seatsOut()).toBe(1)
    await act()
    gate.resolve()
    r.state.wait = undefined
    await rest(10)
    expect(r.pings()).toHaveLength(0)
    expect(r.f.lines.seatsOut()).toBe(0)
  }
})

using('leaves the last 5 % of a quota to people', {}, async r => {
  await r.person('ses_a')
  r.f.meters.go = { ...meter(), windows: meter().windows!.map(w => ({ ...w, percent: 96 })) }
  await pass(80 * minute)
  expect(r.pings()).toHaveLength(0)
  expect(r.status().skipped?.quota).toBeGreaterThan(0)
  r.f.meters.go = meter()
  await pass(5 * minute)
  expect(r.pings()).toHaveLength(1)
})

using('does not read a chat whose cache is surely gone', { limit: 1 }, async r => {
  await r.person('ses_a')
  await pass(10 * minute)
  // Computer sleeps past the 90-min cache life (91 min, still under the 94-min maxSpan).
  vi.setSystemTime(Date.now() + 81 * minute)
  await pass(60 * minute)
  expect(r.pings()).toHaveLength(0)
  expect(r.status()).toMatchObject({ sessions: 0, skipped: { expired: 1 } })
  // Overnight sleep also drops without sending.
  await r.person('ses_b')
  await pass(10 * minute)
  vi.setSystemTime(Date.now() + 8 * 60 * minute)
  await pass(60 * minute)
  expect(r.pings()).toHaveLength(0)
  expect(r.status().sessions).toBe(0)
})

using('stops after a ping that found nothing in the cache', {}, async r => {
  await r.person('ses_a')
  r.state.lost = true
  await pass(3 * 60 * minute)
  expect(r.pings()).toHaveLength(1)
  expect(r.status()).toMatchObject({ sessions: 0, lastHit: 0 })
})

using('stops warming a chat after a sent ping fails, cuts mid-stream, times out, or hits 429', {}, async r => {
  // 502 refusal -> sent only once, never retries at 34/38 min.
  await r.person('ses_502')
  r.state.refuse = { status: 502 }
  await pass(3 * 60 * minute)
  expect(r.pings()).toHaveLength(1)
  expect(r.status()).toMatchObject({ sessions: 0, warms: 0 })

  // Partial output + usage then stream cut -> sent only once, preserves reported usage.
  r.state.refuse = undefined
  r.state.cutAfterUsage = true
  await r.person('ses_cut')
  await pass(3 * 60 * minute)
  expect(r.pings()).toHaveLength(2)
  expect(r.status()).toMatchObject({ sessions: 0, warms: 0, usage: { samples: 1, cacheSamples: 1, input: 40_000, cacheRead: 39_730, output: 1 } })

  // Timeout after send -> sent only once.
  r.state.cutAfterUsage = false
  r.state.hold = new Promise(() => {})
  await r.person('ses_timeout')
  await pass(3 * 60 * minute)
  expect(r.pings()).toHaveLength(3)
  expect(r.status().sessions).toBe(0)

  // 429 after send -> sent only once, cools down the account for the exact 5-min window, then recovers.
  r.state.hold = undefined
  r.state.refuse = { status: 429, retryMs: 5 * minute }
  await r.person('ses_429')
  await pass(30 * minute + 15 * second)
  expect(r.pings()).toHaveLength(4)
  expect(r.status().sessions).toBe(0)
  const refusedAt = r.pings().at(-1)!.at
  await pass(refusedAt + 299_999 - Date.now())
  expect(await r.chat('ses_probe_cool').ask('cooling?')).toBe(429)
  await pass(refusedAt + 300_000 - Date.now())
  expect(await r.chat('ses_probe_warm').ask('ready?')).toBe(200)
  await pass(2 * 60 * minute)
  expect(r.pings()).toHaveLength(4)
})

using('stops on incomplete usage or missing cacheRead, and honors the 50 % boundary', {}, async r => {
  // Missing output (`null`, no completion_tokens in SSE) with low cacheRead (50/40000) -> stops after 1 ping.
  r.state.output = null
  r.state.cached = 50
  await r.person('ses_no_out')
  await pass(3 * 60 * minute)
  expect(r.pings()).toHaveLength(1)
  expect(r.frames[0]).not.toContain('completion_tokens')
  expect(r.status()).toMatchObject({ sessions: 0, lastHit: 50 / 40_000 })

  // Missing cacheRead -> stops after 1 ping.
  r.state.output = 1
  r.state.cached = null
  await r.person('ses_no_cache')
  await pass(3 * 60 * minute)
  expect(r.pings()).toHaveLength(2)
  expect(r.status()).toMatchObject({ sessions: 0 })

  // Exact 50 % stays warm (3 pings); 49.9975 % stops after 1 ping.
  r.state.cached = 20_000
  await r.person('ses_half')
  await pass(3 * 60 * minute)
  expect(r.pings()).toHaveLength(5)
  r.state.cached = 19_999
  await r.person('ses_below')
  await pass(3 * 60 * minute)
  expect(r.pings()).toHaveLength(6)
})

using('enforces the 94-minute absolute send window: on-time, +1 ms over, and pre-send crossing', { limit: 1 }, async r => {
  r.f.lines.setTotalLimit(1)
  const block = () => { r.f.meters.go = { ...meter(), windows: meter().windows!.map(w => ({ ...w, percent: 96 })) } }
  const open = () => { r.f.meters.go = meter() }
  // 1. Delayed pings never stretch warming past 3 hours.
  await r.person('ses_stretch')
  block()
  await pass(85 * minute)
  expect(r.pings()).toHaveLength(0)
  open()
  await pass(5 * minute)
  expect(r.pings()).toHaveLength(1)
  block()
  await pass(85 * minute)
  open()
  await pass(100 * minute)
  expect(r.pings()).toHaveLength(1)
  expect(r.status().sessions).toBe(0)

  // Helper: 30m & 60m ok at exact 0.000 ms timestamps, tool holds the single seat at exact 90m00.000s -> reschedules to 94m00.000s.
  const pushTo94 = async (name: string) => {
    await r.person(name)
    await rest(15)
    const t0 = Date.now()
    const stepTo = async (at: number) => {
      if (at - Date.now() > 15 * second) await pass(at - Date.now() - 15 * second)
      vi.advanceTimersByTime(at - Date.now())
      await rest(30)
    }
    await stepTo(t0 + 30 * minute) // Ping 1 at exact 30m00.000s
    await stepTo(t0 + 60 * minute) // Ping 2 at exact 60m00.000s
    await stepTo(t0 + 89 * minute)
    const hold90 = Promise.withResolvers<void>()
    r.state.slowByText.set('hold-' + name, hold90.promise)
    const busy90 = r.chat('ses_busy_' + name).ask('hold-' + name)
    for (let i = 0; i < 60 && r.f.lines.seatsOut() < 1; i++) await rest(2)
    expect(r.f.lines.seatsOut()).toBe(1)
    const beforeRoom = r.status().skipped?.room ?? 0
    await stepTo(t0 + 90 * minute) // exact 90m00.000s while seat held -> reschedules to exact 94m00.000s
    expect(r.status().skipped?.room).toBe(beforeRoom + 1)
    hold90.resolve()
    await busy90
    r.state.slowByText.delete('hold-' + name)
    await stepTo(t0 + 93 * minute + 45 * second)
    return t0
  }

  // 2. Exact 94m00.000s -> 3rd ping allowed!
  const t0 = await pushTo94('ses_ontime')
  const beforeOnTime = r.pings().length
  vi.advanceTimersByTime(t0 + 94 * minute - Date.now())
  await rest(30)
  expect(r.pings()).toHaveLength(beforeOnTime + 1)
  expect(r.pings().at(-1)!.at - t0).toBe(94 * minute)
  expect(r.status().sessions).toBe(0)

  // 3. 1 ms past 94m (94m00.001s) -> dropped, 0 pings sent, seat returned.
  const t1 = await pushTo94('ses_over1ms')
  const beforeOver1 = r.pings().length
  const gate1 = Promise.withResolvers<void>()
  r.state.wait = gate1.promise
  vi.advanceTimersByTime(t1 + 94 * minute - Date.now())
  await rest(30)
  expect(r.f.lines.seatsOut()).toBe(1)
  vi.advanceTimersByTime(1) // 94m00.001s!
  gate1.resolve()
  r.state.wait = undefined
  await rest(30)
  expect(r.pings()).toHaveLength(beforeOver1)
  expect(r.f.lines.seatsOut()).toBe(0)
  expect(r.status().sessions).toBe(0)

  // 4. Pre-send wait crossing 94m00s to 94m05s -> dropped, 0 third ping, seat returned.
  const t2 = await pushTo94('ses_cross')
  const beforeCross = r.pings().length
  const gate5 = Promise.withResolvers<void>()
  r.state.wait = gate5.promise
  vi.advanceTimersByTime(t2 + 94 * minute - Date.now())
  await rest(30)
  expect(r.f.lines.seatsOut()).toBe(1)
  vi.advanceTimersByTime(5 * second) // 94m05.000s!
  gate5.resolve()
  r.state.wait = undefined
  await rest(30)
  expect(r.pings()).toHaveLength(beforeCross)
  expect(r.f.lines.seatsOut()).toBe(0)
  expect(r.status().sessions).toBe(0)
})

using('rotates one client token immediately without touching another client, and clears old-gen person state', {}, async r => {
  const other = await r.f.issue('pi', 'openai-chat')
  await r.person('ses_a')
  await r.person('ses_other', { token: other.token })
  r.state.hold = new Promise(() => {})
  await pass(30 * minute + 15 * second)
  const inFlight = r.pings().at(-1)!
  expect(r.f.lines.seatsOut()).toBe(1)
  const rotated = await r.f.command({ kind: 'gatewayRotateClient', clientId: r.issued.clientId })
  expect(inFlight.signal.aborted).toBe(true)
  expect(r.f.lines.seatsOut()).toBe(0)
  expect(r.status().sessions).toBe(1)
  r.state.hold = undefined
  await r.chat('ses_a', { token: rotated.token }).ask('first after rotate')
  expect(r.status().sessions).toBe(1)
})

using('a damaged OFF record stays closed even with a valid old backup', { sharedWarm: true }, async r => {
  const peer = createKeepWarmConfig(r.f.root, r.warmDir)
  peer.saveKeepWarm(false)
  peer.saveKeepWarm(true)
  await r.person('ses_before_damage')
  expect(r.status().sessions).toBe(1)
  peer.saveKeepWarm(false)
  expect(JSON.parse(readFileSync(peer.keepWarmOffFile + '.bak', 'utf8')).offEpoch).toBe(1)
  writeFileSync(peer.keepWarmOffFile, '{')
  vi.advanceTimersByTime(100)
  expect.soft(peer.readKeepWarmState()).toEqual({ on: false, offEpoch: -1 })
  await pass(95 * minute)
  expect(r.pings()).toHaveLength(0)
  // A restored ON preference must not bypass the invalid epoch at startup.
  writeFileSync(peer.keepWarmFile, readFileSync(peer.keepWarmFile + '.bak'))
  expect(createKeepWarmConfig(r.f.root, r.warmDir).initialEnabled).toBe(false)
  peer.saveKeepWarm(false)
  expect(peer.readKeepWarm()).toBe(false)
  expect(peer.readKeepWarmState().offEpoch).toBeGreaterThan(2)
})

using('explicit repair within a polling interval fences every pre-damage session', { sharedWarm: true }, async r => {
  const peer = createKeepWarmConfig(r.f.root, r.warmDir)
  peer.saveKeepWarm(false)
  peer.saveKeepWarm(true)
  await r.person('ses_old_epoch')
  expect(r.status().sessions).toBe(1)
  writeFileSync(peer.keepWarmOffFile, '{')
  vi.advanceTimersByTime(100)
  createKeepWarmConfig(r.f.root, r.warmDir).saveKeepWarm(true)
  expect(peer.readKeepWarmState().offEpoch).toBeGreaterThan(1)
  await pass(95 * minute)
  expect(r.pings()).toHaveLength(0)
  await r.person('ses_new_epoch')
  await pass(31 * minute)
  expect(r.pings()).toHaveLength(1)
})

using('a failed OFF write prevents a 100ms reopen by either instance until a new epoch is durable', { sharedWarm: true }, async r => {
  const peer = createKeepWarmConfig(r.f.root, r.warmDir)
  peer.saveKeepWarm(false)
  peer.saveKeepWarm(true)
  await r.person('ses_before_failure')
  expect(r.status().sessions).toBe(1)
  const blocked = peer.keepWarmOffFile + '.bak'
  mkdirSync(blocked)
  expect.soft(() => peer.saveKeepWarm(false)).toThrow()
  vi.advanceTimersByTime(100)
  expect.soft(() => peer.saveKeepWarm(true)).toThrow()
  const other = createKeepWarmConfig(r.f.root, r.warmDir)
  expect.soft(() => other.saveKeepWarm(true)).toThrow()
  expect.soft(other.readKeepWarm()).toBe(false)
  // Repair within the same polling gap. ON has to finish publishing the missed OFF first.
  rmdirSync(blocked)
  other.saveKeepWarm(true)
  expect.soft(other.readKeepWarmState()).toEqual({ on: true, offEpoch: 2 })
  await pass(95 * minute)
  expect(r.pings()).toHaveLength(0)
  await r.person('ses_after_retry')
  await pass(31 * minute)
  expect(r.pings()).toHaveLength(1)
})

using('preserves byte-identical body on >=1 MiB named/unnamed chats and uses degraded body after picture refusal', { sees: true }, async r => {
  const big = 'x'.repeat(1_100_000)
  const c1 = r.chat('ses_big')
  await c1.ask(big)
  await pass(30 * second)
  await c1.ask('follow up')
  const last1 = r.log.at(-1)!
  const noId = { headers: claude('cli', undefined, '') }
  const c2 = r.chat('', noId)
  await c2.ask(big + 'u')
  await pass(30 * second)
  await c2.ask('follow up unnamed')
  const c3 = r.chat('ses_pic_retry')
  await c3.ask('turn one')
  await pass(30 * second)
  r.state.refusePictureOnce = true
  const badPic = 'data:image/png;base64,' + 'AAAA'.repeat(100)
  expect(await c3.ask([{ type: 'text', text: 'check bad pic' }, { type: 'image_url', image_url: { url: badPic } }])).toBe(200)
  const last3 = r.log.at(-1)!
  expect(last3.body).not.toContain(badPic)

  await pass(31 * minute)
  const sentPings = r.pings()
  expect(sentPings).toHaveLength(3)
  expect(sentPings[0]!.request).toEqual({ ...last1.request, max_tokens: 1 })
  expect(() => encodeRequest(sentPings[0]!.request)).not.toThrow()
  expect(sentPings[1]!.body).toContain(big + 'u')
  expect(sentPings[2]!.request).toEqual({ ...last3.request, max_tokens: 1 })
  expect(sentPings[2]!.body).not.toContain(badPic)
})

const enumTools = (n: number) => [{ type: 'function', function: { name: 'pick', description: 'Pick', parameters: { type: 'object',
  properties: { code: { type: 'string', enum: Array.from({ length: 8_192 }, (_, i) => String(n * 100_000 + i).padStart(7, '0')) } } } } }]

using('keeps only exact backing stores at the 64 MiB boundary and evicts the oldest first', { sees: true }, async r => {
  const url = 'data:image/png;base64,' + 'A'.repeat(1_990_036)
  const add = async (n: number) => {
    const c = r.chat('ses_edge_' + n, { tools: enumTools(n) })
    expect(await c.ask('hi' + 'a'.repeat(24_401))).toBe(200)
    await pass(15 * second)
    expect(await c.ask([{ type: 'text', text: 'next' }, { type: 'image_url', image_url: { url } }])).toBe(200)
    r.log.length = 0
  }
  // Inspect the queued bodies themselves, independent of GC timing and unrelated Node allocations.
  let chats!: Map<string, object>
  const set = Map.prototype.set
  Map.prototype.set = function (key, value) {
    if (value?.key === key && value?.turn && value?.bytes) chats = this
    return set.call(this, key, value)
  }
  try { await add(1) } finally { Map.prototype.set = set }
  for (let n = 2; n <= 32; n++) await add(n)
  expect(chats.size).toBe(32)
  const bodies = [...chats.values()].flatMap(c => Object.values(c).flat().filter(Buffer.isBuffer))
  const stores = new Set(bodies.map(b => b.buffer))
  const encoded = bodies.reduce((sum, b) => sum + b.byteLength, 0)
  expect(encoded + 32 * 256).toBe(TOOL_WARM.maxBytes - 32)
  expect([...stores].reduce((sum, b) => sum + b.byteLength, 0)).toBe(encoded)
  expect(stores.size).toBe(32)
  await add(33)
  await pass(31 * minute)
  const codes = r.pings().map(p => p.request.tools[0].function.parameters.properties.code.enum[0])
  expect(codes).toEqual(Array.from({ length: 32 }, (_, i) => String((i + 2) * 100_000).padStart(7, '0')))
})

using('counts tool schema key names and 8,192-item short-string enum arrays in the 64 MiB budget', { sees: true }, async r => {
  const img = 'data:image/png;base64,' + 'A'.repeat(2_036_000)
  for (let n = 1; n <= 32; n++) {
    const c = r.chat('ses_enum_' + n, { tools: enumTools(n) })
    await c.ask([{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: img } }])
    await pass(30 * second)
    await c.ask('next')
  }
  expect(r.status().sessions).toBe(31)
})

using('holds a limited amount of text and pictures, the newest', { sees: true }, async r => {
  const url = (n: number) => 'data:image/png;base64,' + String(n).repeat(30 * 1024 * 1024)
  for (let n = 1; n <= 3; n++) {
    const c = r.chat('ses_' + n)
    await c.ask([{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: url(n) } }])
    await pass(30 * second)
    await c.ask('and now?')
  }
  expect(r.status().sessions).toBe(2)
  await pass(31 * minute)
  expect(r.pings().map(p => /base64,(\d)/.exec(p.body)![1])).toEqual(['2', '3'])
})

using('holds at most 32 chats, dropping the oldest', {}, async r => {
  for (let n = 1; n <= TOOL_WARM.maxChats + 2; n++) {
    const c = r.chat('ses_' + n)
    expect(await c.ask('chat_' + n)).toBe(200)
    await pass(30 * second)
    expect(await c.ask('again')).toBe(200)
  }
  expect(r.status().sessions).toBe(TOOL_WARM.maxChats)
  await pass(31 * minute)
  expect(r.pings().map(p => p.request.messages[1].content)).toEqual(Array.from({ length: TOOL_WARM.maxChats }, (_, i) => 'chat_' + (i + 3)))
})

using('accounts for warm cost on ok, cut, and yielded pings with complete usage in both live settlement and run-log backfill', { withSavings: true }, async r => {
  const oneCost = (39_730 * FLASH_PRICE.hit + 270 * FLASH_PRICE.miss + 1 * FLASH_PRICE.output) / 1e6
  // 1. Successful warm ping (then drop via compaction so ses_ok doesn't ping again during ses_cut).
  const okChat = await r.person('ses_ok')
  await pass(31 * minute)
  expect(r.pings()).toHaveLength(1)
  expect(r.savings!.view().savings!.month[0]!.warm).toBeCloseTo(oneCost, 10)
  await okChat.ask('You MUST summarize the conversation above into a structured summary for another agent. ' + 'Keep every detail. '.repeat(20), { tools: [] })
  const toolAfterOk = r.savings!.view(['pi']).savings!.tools![0]!.month.input

  // 2. Stream cut after full usage (`unknown`) -> counted once in warm cost, warms count unchanged, tool usage unchanged.
  r.state.cutAfterUsage = true
  await r.person('ses_cut')
  await pass(31 * minute)
  expect(r.pings()).toHaveLength(2)
  expect(r.status().warms).toBe(1)
  expect(r.savings!.view().savings!.month[0]!.warm).toBeCloseTo(2 * oneCost, 10)

  // 3. Yielded after full usage (`cancelled`) -> counted once in warm cost, tool usage unchanged.
  r.state.cutAfterUsage = false
  r.state.yieldAfterUsage = true
  await r.person('ses_yield')
  await pass(30 * minute + 15 * second)
  r.f.owner.yieldWarm()
  await rest(20)
  expect(r.pings()).toHaveLength(3)
  expect(r.status().warms).toBe(1)
  expect(r.savings!.view().savings!.month[0]!.warm).toBeCloseTo(3 * oneCost, 10)
  // Real chats added 2 turns per person (40k each × 2 × 2 = 160k); warm pings added 0 to tool usage.
  expect(r.savings!.view(['pi']).savings!.tools![0]!.month.input).toBe(toolAfterOk + 4 * 40_000)

  // 4. Fresh savings backfill from run-log + SQLite produces exact same warm cost without double counting.
  await r.runLog!.flush()
  r.savings!.dispose()
  rmSync(join(r.f.root, 'savings.v1.json'), { force: true })
  rmSync(join(r.f.root, 'savings.v1.json.bak'), { force: true })
  vi.advanceTimersByTime(1000)
  const fresh = createSavings(r.f.root, undefined, () => r.f.lines.usageAccounts())
  try {
    await fresh.ready
    expect(fresh.view().savings!.month[0]!.warm).toBeCloseTo(3 * oneCost, 10)
    expect(fresh.view(['pi']).savings!.tools![0]!.month.input).toBe(toolAfterOk + 4 * 40_000)
  } finally { fresh.dispose() }
})

using('is written down as warming, apart from the desktop, and not as a request of the tool', {}, async r => {
  await r.person('ses_a')
  const { telemetry } = await r.f.command({ kind: 'gatewayStatus' })
  await pass(31 * minute)
  expect(r.settled.filter(s => s.warm)).toEqual([{ warm: true, state: 'ok', read: 39_730 }])
  expect(r.traced).toEqual(['leased false', 'ok'])
  const files = readdirSync(r.f.root, { recursive: true }).map(n => join(r.f.root, String(n))).filter(n => statSync(n).isFile())
  expect(files.length).toBeGreaterThan(0)
  for (const file of files) expect(readFileSync(file, 'latin1')).not.toMatch(/(first|second) question/)
  const after = await r.f.command({ kind: 'gatewayStatus' })
  expect(after.telemetry.clients.map((c: { okCount: number }) => c.okCount)).toEqual(telemetry.clients.map((c: { okCount: number }) => c.okCount))
  expect(after.activeClients).toBe(0)
  expect(r.f.owner.busy()).toBe(false)
  expect(r.status()).toMatchObject({ warms: 1, lastHit: 39_730 / 40_000, usage: { samples: 1, cacheSamples: 1, input: 40_000, cacheRead: 39_730, output: 1 } })
})
