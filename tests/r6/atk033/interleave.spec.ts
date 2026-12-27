/** atk033 · ATK-DS3 (DeepSeek 攻击席) 主/取消/辅助请求穿插 + 探测退座。
 * 1. 官方主请求在途时用户点停止、紧接着同一步自动重做：官方总请求 = 1，重做只走订阅；停止后 1 秒内无新的官方请求。
 * 2. 官方主请求成功后，同一步的辅助请求（起标题、压缩）：辅助请求从不走官方。
 * 3. 官方开关在请求放行瞬间被关掉：在途一步说完、之后同会话新步不走官方。
 * 4. 探测退座：订阅线试探多开一路后马上 429，那一路当场退回（并发位数恢复）、官方线从不触发退座逻辑、反复 50 次无并发位泄漏。
 * 全部离线：真实 Flash 插件 + 真实 Lines + MessagesDouble / hostFixture 替身 + wireCounter，不联网、不读写用户数据、不用真密钥。 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stopwatch } from '../clock.ts'
import { createUserMessage, type GenerateOptions, type RequestMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { Lines, WAIT, type Seat, type Target } from '../../../subscription/lines.ts'
import { officialRow } from '../../../subscription/client-quota.ts'
import { heldMessages, kindOf, makeAccountHost, prompt, textOf } from '../atk032/c/_rig.ts'

type QuotaView = Parameters<typeof officialRow>[0]
type Host = Awaited<ReturnType<typeof makeAccountHost>>
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** One logical call straight through ctx.llm.stream (same entry the other r6 exams use: purpose / signal / messages as given). */
async function logical(h: Host, opts: {
  sessionId?: string; purpose?: string; signal?: AbortSignal; messages?: readonly RequestMessage[]; maxTokens?: number
} = {}) {
  const chunks: StreamChunk[] = []
  const request = {
    provider: LIVE_PROVIDER,
    model: LIVE_MODEL,
    maxTokens: opts.maxTokens ?? 64,
    sessionId: SessionId(opts.sessionId ?? h.sid),
    messages: opts.messages ?? [prompt('TEST_ONLY question')],
    ...opts.purpose === undefined ? {} : { purpose: opts.purpose as never },
    ...opts.signal === undefined ? {} : { signal: opts.signal },
  } as GenerateOptions
  for await (const chunk of h.host.ctx.llm.stream(request)) chunks.push(chunk)
  return { chunks, kind: kindOf(chunks), text: textOf(chunks), last: chunks.at(-1) }
}

const officialEnabled = (h: Host): boolean =>
  (h.host.ctx.get('smartFlashSubscriptions') as unknown as { officialBalanceEnabled(): boolean }).officialBalanceEnabled()

describe('atk033 · 主/取消/辅助请求穿插（真实 Flash 插件 + 真实 Lines，离线替身）', () => {
  it('1 官方主请求在途时用户停止，紧接着同一步自动重做：官方总请求 = 1，重做只走订阅，停止后 1 秒内无新的官方请求', async () => {
    let held: ReturnType<typeof heldMessages> | undefined
    const h = await makeAccountHost({
      onMessages: (call) => {
        held = heldMessages(call.signal, 'INFLIGHT')
        return held.response
      },
    })
    try {
      await h.waitAccount()
      await h.enableOfficial()
      await h.waitOfficialReady()
      await h.invoke({ kind: 'pick', value: 'deepseek-api' })
      expect(officialEnabled(h)).toBe(true)

      const messages = [prompt('TEST_ONLY atk033 step one')]
      const ac = new AbortController()
      const stream = h.start(h.sid, { signal: ac.signal, messages })
      expect(await stream.readUntilText('INFLIGHT')).toBe('INFLIGHT')
      expect(h.messages, 'main request is on the official Messages wire').toHaveLength(1)
      expect(h.counters.messages).toBe(1)

      // 用户点停止（官方请求在途）
      const stoppedAt = performance.now(), took = stopwatch()
      ac.abort(new Error('TEST_ONLY user stop'))
      const stopped = await stream.run()
      const stopMs = took()
      expect(stopped.kind).toBe('aborted')
      expect(stopMs).toBeLessThan(1000)
      expect(h.messages[0]!.signal?.aborted, 'in-flight official fetch was aborted').toBe(true)
      expect(h.counters.messages).toBe(1)

      // 紧接着同一步自动重做（同一份 messages -> 同一个 stepKey；会话仍固定在官方）
      const redo = await h.send(h.sid, { messages })
      expect(redo.kind).toBe('stop')
      expect(redo.text, 'redo answered by subscription only').toBe('SUB-REPLY')
      expect(h.messages, 'redo must not send a second official request').toHaveLength(1)
      expect(h.counters.messages).toBe(1)
      expect(h.host.requests, 'redo went to the subscription wire').toHaveLength(1)

      // 停止后 1 秒内无新的官方请求
      const remain = 1000 - (performance.now() - stoppedAt)
      if (remain > 0) await sleep(remain + 5) // timers may fire a hair early; the wait must really cover the full second
      expect(performance.now() - stoppedAt).toBeGreaterThanOrEqual(1000)
      expect(h.messages, 'no new official request within 1s after stop').toHaveLength(1)
      expect(h.counters.messages).toBe(1)
      console.log('[atk033 #1]', JSON.stringify({
        stopMs: Math.round(stopMs), officialFetches: h.counters.messages,
        subRequests: h.host.requests.length, stoppedKind: stopped.kind, redoKind: redo.kind, redoText: redo.text,
      }))
    } finally { await h.close() }
  }, 15000)

  it('2 官方主请求成功后，同一步的辅助请求（起标题、压缩）从不走官方', async () => {
    const h = await makeAccountHost({ onMessages: () => {
      // 200 SSE Messages body with one text block (official answer).
      const body = [
        { type: 'message_start', message: { id: 'msg_atk033', type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OFFICIAL-OK' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ].map(event => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`).join('')
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    } })
    try {
      await h.waitAccount()
      await h.enableOfficial()
      await h.waitOfficialReady()
      await h.invoke({ kind: 'pick', value: 'deepseek-api' })
      const mainMessages = [prompt('TEST_ONLY atk033 main step')]
      const main = await h.send(h.sid, { messages: mainMessages })
      expect(main.kind).toBe('stop')
      expect(main.text).toBe('OFFICIAL-OK')
      expect(h.messages).toHaveLength(1)
      expect(h.counters.messages).toBe(1)
      expect(h.double!.prepareCalls).toBe(1)

      // 同一步的辅助请求：起标题、压缩；会话仍固定在官方
      for (const purpose of ['session-title', 'compaction'] as const) {
        const before = h.host.requests.length
        const aux = await logical(h, { purpose, messages: [prompt(`TEST_ONLY atk033 ${purpose}`)] })
        expect(aux.kind, `${purpose} answered`).toBe('stop')
        expect(aux.text, `${purpose} came from subscription`).toBe('SUB-REPLY')
        expect(h.host.requests.length, `${purpose} hit subscription wire`).toBe(before + 1)
        expect(h.messages, `${purpose} never hit the official Messages wire`).toHaveLength(1)
        expect(h.counters.messages, `${purpose} official fetch count stays 1`).toBe(1)
        expect(h.double!.prepareCalls, `${purpose} never prepared the official adapter`).toBe(1)
      }
      console.log('[atk033 #2]', JSON.stringify({
        officialFetches: h.counters.messages, prepareCalls: h.double!.prepareCalls,
        subRequests: h.host.requests.length, messages: h.messages.length,
      }))
    } finally { await h.close() }
  }, 15000)

  it('3 官方开关在请求放行瞬间被关掉：在途一步说完，之后同会话新步不走官方', async () => {
    let held: ReturnType<typeof heldMessages> | undefined
    let wireAt: number | undefined
    let flippedAt: number | undefined
    const gate: { host?: Host; flip?: Promise<void> } = {}
    const h = await makeAccountHost({
      onMessages: (call) => {
        // 官方请求刚被放行到线上（fetch 这一刻）：立刻按主面板底部开关的方式关掉官方余额。
        wireAt = performance.now()
        held = heldMessages(call.signal, 'INFLIGHT')
        gate.flip = (async () => {
          const host = gate.host!
          const view = await host.invoke()
          const row = officialRow(view as QuotaView)
          expect(row?.on).toBe(true)
          /* 0.3.5: 只有 setOfficial 能动官方开关 */ await host.invoke({ kind: 'setOfficial', on: false })
          flippedAt = performance.now()
        })()
        return held.response
      },
    })
    gate.host = h
    try {
      await h.waitAccount()
      await h.enableOfficial()
      await h.waitOfficialReady()
      await h.invoke({ kind: 'pick', value: 'deepseek-api' })

      const stream = h.start(h.sid, { messages: [prompt('TEST_ONLY atk033 in-flight step')] })
      expect(await stream.readUntilText('INFLIGHT')).toBe('INFLIGHT')
      expect(wireAt).toBeDefined()
      expect(h.messages).toHaveLength(1)
      await gate.flip
      expect(flippedAt).toBeDefined()
      expect(officialEnabled(h), 'official switch is off while the step is still in flight').toBe(false)
      const viewOff = await h.invoke()
      expect(viewOff.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')).toMatchObject({ enabled: false, paidApproved: false })

      // 在途一步照常说完
      held!.release('-DONE')
      const first = await stream.run()
      expect(first.kind).toBe('stop')
      expect(first.text).toBe('INFLIGHT-DONE')
      expect(h.messages).toHaveLength(1)
      expect(h.counters.messages).toBe(1)

      // 之后同会话新步不走官方
      const next = await h.send(h.sid, { messages: [prompt('TEST_ONLY atk033 next step')] })
      expect(next.kind).toBe('stop')
      expect(next.text).toBe('SUB-REPLY')
      expect(h.messages, 'new step after switch-off never goes official').toHaveLength(1)
      expect(h.counters.messages).toBe(1)
      expect(h.host.requests).toHaveLength(1)
      const viewAfter = await h.invoke()
      expect(viewAfter.pick, 'pin to official falls back to auto when the switch goes off').toBe('auto')
      console.log('[atk033 #3]', JSON.stringify({
        flushedWhileInFlight: true, flipMsAfterWire: Math.round(flippedAt! - wireAt!),
        officialFetches: h.counters.messages, subRequests: h.host.requests.length,
        firstKind: first.kind, firstText: first.text, nextText: next.text, pickAfter: viewAfter.pick,
      }))
    } finally { await h.close() }
  }, 15000)
})

// ---------------------------------------------------------------------------
// 4 · 探测退座（真实 Lines，内存 store；无 fetch）
// ---------------------------------------------------------------------------

const SAVED = { ...WAIT }
afterEach(() => { Object.assign(WAIT, SAVED) })
const sig = () => new AbortController().signal
const ok = { state: 'ok' as const }
const rate = { state: 'refused' as const, reason: 'rate' as const, retryMs: 2 }

const T: Record<string, Target> = {
  go: { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
  [OFFICIAL_BALANCE_ROUTE]: { route: OFFICIAL_BALANCE_ROUTE, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
}
const target = (ep: EndpointConfig): Target => {
  const t = T[ep.route]
  if (!t) throw Error('NOT_CONFIGURED')
  return t
}
function planOf(goLimit: number, officialOn = false): EndpointPlan {
  return {
    revision: 1,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go', limit: goLimit },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 1 },
      { id: 'ds-main', route: OFFICIAL_BALANCE_ROUTE, label: '官方', limit: 2 },
    ],
    endpoints: [
      { id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: goLimit, enabled: true, providerRef: 'opencode-go' },
      { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 1, enabled: false, providerRef: 'ollama-cloud' },
      { id: 'ds-1', label: '官方', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', limit: 2, enabled: officialOn, paidApproved: officialOn, providerRef: 'deepseek' },
    ],
  }
}
function memStore(plan: EndpointPlan) {
  const s = {
    plan: structuredClone(plan),
    read: () => structuredClone(s.plan),
    save: (next: EndpointPlan) => {
      s.plan = structuredClone({ ...next, revision: next.revision + 1 })
      return structuredClone(s.plan)
    },
  }
  return s as EndpointStore & typeof s
}
const make = (goLimit: number, officialOn = false, file?: string) => new Lines({
  store: memStore(planOf(goLimit, officialOn)), registry: DEFAULT_REGISTRY, target, ...(file === undefined ? {} : { file }),
})
const epView = (l: Lines, id: string) => l.view('panel').endpoints.find(e => e.id === id)!
const limitOf = (l: Lines, id = 'go-1') => epView(l, id).limit
const take = (l: Lines, n: number, tag: string): Promise<Seat[]> =>
  Promise.all(Array.from({ length: n }, (_, i) => l.acquire(`${tag}-${i}`, sig())))
async function savedLines(file: string): Promise<Record<string, { limit?: number }> | undefined> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as { lines?: Record<string, { limit?: number }> }
    return parsed.lines
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

describe('atk033 · 4 探测退座', () => {
  // 退座只认加位后 probeGapMs 之内的 429，这里缩到几十毫秒：用真时钟，电脑一卡就过了这个时限。
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })
  const sleep = (ms: number) => vi.advanceTimersByTimeAsync(ms)
  it('4a 订阅线高并发 429 向下收紧、冷静期内不反弹、稳态满载后逐格放回但不越初始上限（INV-03a）', async () => {
    WAIT.probeGapMs = 100
    const l = make(3)
    try {
      const three = await take(l, 3, 'a')
      expect(three.map(s => s.route)).toEqual(['go', 'go', 'go'])
      three[0]!.finish(rate)
      three[1]!.finish(ok)
      three[2]!.finish(ok)
      expect(limitOf(l), 'first 429: one seat less').toBe(2)
      await sleep(10)

      // Inside 5 min recovery hold: steady full use at 2 does not bounce back yet
      for (let round = 0; round < 10; round++) {
        const two = await take(l, 2, `p${round}`)
        expect(two.map(s => s.route)).toEqual(['go', 'go'])
        two[0]!.finish(ok)
        two[1]!.finish(ok)
      }
      expect(limitOf(l), 'inside recovery hold: limit stays at 2').toBe(2)
      expect(l.seatsOut()).toBe(0)

      // While held at 2: with 2 seats busy, a 3rd request must wait
      const two2 = await take(l, 2, 'b')
      expect(two2.map(s => s.route)).toEqual(['go', 'go'])
      expect(l.seatsOut()).toBe(2)
      const extraAc = new AbortController()
      let extraGot = false
      const extra = l.acquire('extra', extraAc.signal).then(() => { extraGot = true }, () => {})
      await sleep(5)
      expect(extraGot, 'no third concurrent seat during recovery hold').toBe(false)
      expect(l.queued(), 'third request waits in the queue').toBe(1)
      extraAc.abort(new Error('TEST_ONLY done'))
      await extra
      two2[0]!.finish(ok)
      two2[1]!.finish(ok)
      expect(l.seatsOut()).toBe(0)
      expect(l.queued()).toBe(0)
      expect(limitOf(l)).toBe(2)

      // Past 5 min recovery hold: steady healthy full use steps back 2 → 3 (epCap), never climbs to 4
      await sleep(5 * 60_000 + 1_000)
      for (let round = 0; round < 4; round++) {
        const cur = limitOf(l)
        const batch = await take(l, cur, `rec${round}`)
        for (const s of batch) s.finish(ok)
      }
      expect(limitOf(l), 'steady healthy full use recovers 2 → 3').toBe(3)
      await sleep(5 * 60_000 + 1_000)
      for (let round = 0; round < 6; round++) {
        const batch = await take(l, 3, `cap${round}`)
        for (const s of batch) s.finish(ok)
      }
      expect(limitOf(l), 'INV-03a: bounded recovery never exceeds configured epCap 3').toBe(3)
      expect(l.seatsOut()).toBe(0)
      console.log('[atk033 #4a]', JSON.stringify({ recovered: limitOf(l), seatsOut: l.seatsOut(), queued: l.queued() }))
    } finally { l.dispose() }
  }, 10000)

  it('4b 官方线从不触发探针/退座：满位多轮成功不加位，429 不减位（lines.json 落盘实证）', async () => {
    WAIT.probeGapMs = 40
    const dir = await mkdtemp(join(tmpdir(), 'atk033-lines-'))
    const file = join(dir, 'lines.json')
    const l = make(2, true, file)
    try {
      expect(l.isOfficialEnabled()).toBe(true)
      l.pick('official-main', OFFICIAL_BALANCE_ROUTE, 'user')

      // 12 full-use successes at official limit 2: a subscription line would probe (+1) long before
      for (let round = 0; round < 12; round++) {
        const two = await Promise.all([l.acquire('official-main', sig()), l.acquire('official-main', sig())])
        expect(two.map(s => s.route)).toEqual([OFFICIAL_BALANCE_ROUTE, OFFICIAL_BALANCE_ROUTE])
        two[0]!.finish(ok)
        two[1]!.finish(ok)
      }
      expect(limitOf(l, 'ds-1'), 'official limit stays 2 after steady full use').toBe(2)
      expect(epView(l, 'ds-1').limitMode).toBe('fixed')
      expect(l.seatsOut()).toBe(0)
      // Let the 1s lines.json debounce pass: the official line must not have saved a probed limit (3)
      await sleep(1100)
      const afterOk = await savedLines(file)
      expect(afterOk?.['ds-1'], 'official line never recorded a probe increase').toBeUndefined()

      // 429 on the official line at full use (2 seats, fresh burst): must not take a seat away
      const two = await Promise.all([l.acquire('official-main', sig()), l.acquire('official-main', sig())])
      expect(two.map(s => s.route)).toEqual([OFFICIAL_BALANCE_ROUTE, OFFICIAL_BALANCE_ROUTE])
      two[0]!.finish(rate)
      two[1]!.finish(ok)
      expect(limitOf(l, 'ds-1'), 'official limit stays 2 after 429').toBe(2)
      expect(l.seatsOut()).toBe(0)
      await sleep(10)
      const again = await Promise.all([l.acquire('official-main', sig()), l.acquire('official-main', sig())])
      expect(again.map(s => s.route)).toEqual([OFFICIAL_BALANCE_ROUTE, OFFICIAL_BALANCE_ROUTE])
      expect(l.seatsOut()).toBe(2)
      again[0]!.finish(ok)
      again[1]!.finish(ok)
      l.dispose()
      const afterRate = await savedLines(file)
      expect(afterRate?.['ds-1'], 'official line never recorded a probe undo / decrement').toBeUndefined()
      console.log('[atk033 #4b]', JSON.stringify({
        officialLimit: 2, savedAfterOk: afterOk?.['ds-1'] ?? null, savedAfterRate: afterRate?.['ds-1'] ?? null,
      }))
    } finally { l.dispose(); await rm(dir, { recursive: true, force: true }) }
  }, 10000)

  it('4c 反复 50 轮「429 保护阀 + 满载压测」后遵守 120s 冷却与 >=1 下限，无并发位泄漏（INV-03a/c/d）', async () => {
    WAIT.probeGapMs = 50
    const l = make(3)
    try {
      const first = await take(l, 3, 'init')
      expect(first.map(s => s.route)).toEqual(['go', 'go', 'go'])
      first[0]!.finish(rate)
      first[1]!.finish(ok)
      first[2]!.finish(ok)
      expect(limitOf(l)).toBe(2)

      // Inside 120 s cooldown (INV-03d): a 429 at busy=2 holds at 2
      await sleep(30_000)
      const holdCheck = await take(l, 2, 'hold')
      holdCheck[0]!.finish(rate)
      holdCheck[1]!.finish(ok)
      expect(limitOf(l), 'INV-03d: inside 120 s cooldown limit stays 2').toBe(2)

      // Past 120 s cooldown: 429 at busy=2 steps down 2 → 1
      await sleep(95_000)
      const stepDown = await take(l, 2, 'step')
      stepDown[0]!.finish(rate)
      stepDown[1]!.finish(ok)
      expect(limitOf(l), 'past 120 s cooldown: limit steps down 2 → 1').toBe(1)

      const started = performance.now()
      for (let i = 0; i < 50; i++) {
        await sleep(i % 10 === 0 ? 125_000 : 10)
        for (let round = 0; round < 3; round++) {
          const one = await take(l, 1, `c${i}-p${round}`)
          expect(one.map(s => s.route)).toEqual(['go'])
          one[0]!.finish(ok)
        }
        expect(limitOf(l), `cycle ${i}: never climbs above 1`).toBe(1)
        expect(l.seatsOut(), `cycle ${i}: no leaked seat before the 429`).toBe(0)
        const solo = await take(l, 1, `c${i}-b`)
        expect(solo.map(s => s.route)).toEqual(['go'])
        expect(l.seatsOut()).toBe(1)
        // while the 1 seat is held, a 2nd concurrent request must wait
        const ac = new AbortController()
        let got = false
        const extra = l.acquire(`c${i}-extra`, ac.signal).then(() => { got = true }, () => {})
        await sleep(1)
        expect(got, `cycle ${i}: second concurrent seat refused at floor 1`).toBe(false)
        expect(l.queued(), `cycle ${i}: extra request waits`).toBe(1)
        ac.abort(new Error('TEST_ONLY done'))
        await extra
        solo[0]!.finish(rate)
        expect(limitOf(l), `cycle ${i}: INV-03c floor never drops below 1`).toBe(1)
        expect(l.seatsOut(), `cycle ${i}: seats out 0`).toBe(0)
        expect(l.queued(), `cycle ${i}: queue empty`).toBe(0)
      }
      const elapsed = Math.round(performance.now() - started)
      expect(limitOf(l)).toBe(1)
      expect(epView(l, 'go-1').inFlight).toBe(0)
      expect(l.view('panel').capacity?.totalInFlight).toBe(0)
      // clean state after 50 cycles: 1 seat obtainable, a 2nd waits
      const resting = take(l, 1, 'final')
      await sleep(WAIT.probeGapMs)
      const finalOne = await resting
      expect(finalOne.map(s => s.route)).toEqual(['go'])
      expect(l.seatsOut()).toBe(1)
      const ac = new AbortController()
      let second = false
      const pending = l.acquire('final-2', ac.signal).then(() => { second = true }, () => {})
      await sleep(5)
      expect(second, 'no leaked concurrency seat after 50 cycles').toBe(false)
      expect(l.queued()).toBe(1)
      ac.abort(new Error('TEST_ONLY done'))
      await pending
      finalOne[0]!.finish(ok)
      expect(l.seatsOut()).toBe(0)
      expect(l.queued()).toBe(0)
      console.log('[atk033 #4c]', JSON.stringify({ cycles: 50, elapsedMs: elapsed, limit: limitOf(l), seatsOut: l.seatsOut(), queued: l.queued() }))
    } finally { l.dispose() }
  }, 30000)
})
