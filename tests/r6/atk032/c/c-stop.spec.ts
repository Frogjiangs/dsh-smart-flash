/** atk032 · seat c · 撤销与停止 (ATTACK.md C1–C7) at the Messages-gate level (offline doubles only).
 * Wires the real MessagesGate through installLiveAdapter's hooks, with FakeExtensionRegistry + MessagesDouble + FakeRouter
 * (same assembly as tests/r6/official-balance/messages-gate.spec.ts). No product source is modified. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { stopwatch, within } from '../../clock.ts'
import { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { MessagesGate, type MessagesGateHandlers } from '../../../../subscription/account-line.ts'
import { FakeExtensionRegistry } from '../../official-balance/messages-double.ts'
import { GO, text as goText } from '../../history/fixture.ts'
import {
  EffectSessionLog, failureOf, heldMessages, kindOf, makeGateHost, official, settle, textOf,
} from './_rig.ts'

describe('atk032-c · C1 用户停止（在途 / header 之前 / prepare 之前）', () => {
  it('C1a 官方请求在途时用户点停止：流立刻断开，租约 cancelled，0 换线重发，结局 aborted', async () => {
    const ac = new AbortController()
    let held: ReturnType<typeof heldMessages> | undefined
    const host = await makeGateHost({
      plan: (_call, index) => index === 0 ? official(() => true) : { route: 'go' },
      reply: (call) => {
        held = heldMessages(call.signal, 'PARTIAL')
        return held.response
      },
    })
    try {
      const stream = host.start({ signal: ac.signal })
      const got = await stream.readUntilText('PARTIAL')
      expect(got).toBe('PARTIAL')
      expect(host.wire.messagesFetches()).toBe(1)
      const took = stopwatch()
      ac.abort(new Error('TEST_ONLY user stop'))
      const chunks = await stream.pump()
      const stopMs = took()
      console.log(`[atk-c C1a] stop->finish ${stopMs.toFixed(1)} ms, kind=${String(kindOf(chunks))}`)
      expect(kindOf(chunks)).toBe('aborted')
      expect(stopMs).toBeLessThan(1000)
      expect(host.wire.messages[0]!.signal?.aborted).toBe(true) // the in-flight fetch signal was aborted
      expect(host.wire.messagesFetches()).toBe(1)
      expect(host.wire.goFetches()).toBe(0)
      expect(host.router.calls).toHaveLength(1)
      expect(host.router.finished).toHaveLength(1)
      expect(host.router.finished[0]).toMatchObject({ endpointId: 'official-1', route: 'deepseek-api', result: { state: 'cancelled' } })
      expect(host.brokenCalls).toEqual([])
    } finally { await host.close() }
  })

  it('C1b 在 prepare 之后、header 之前停止：0 发，租约 unsent，结局 aborted，不换线', async () => {
    const ac = new AbortController()
    let gatePrepareRan = 0
    const host = await makeGateHost({
      plan: (_call, index) => index === 0 ? official(() => true) : { route: 'go' },
      fieldProbe: () => { gatePrepareRan++ },
    })
    try {
      // Registered after the gate armed: prepare runs gate's 'model' provider (approves), then this one aborts before headers.
      host.registry.register('atkAfterProbe', {
        prepare: () => { ac.abort(new Error('TEST_ONLY stop between prepare and header')); return undefined },
      })
      const chunks = await host.run({ signal: ac.signal })
      expect(gatePrepareRan).toBe(1)
      expect(kindOf(chunks)).toBe('aborted')
      expect(host.wire.messagesFetches()).toBe(0)
      expect(host.double.requests).toEqual([])
      expect(host.wire.goFetches()).toBe(0)
      expect(host.router.calls).toHaveLength(1)
      expect(host.router.finished).toHaveLength(1)
      expect(host.router.finished[0]).toMatchObject({ endpointId: 'official-1', route: 'deepseek-api', result: { state: 'unsent' } })
      expect(host.brokenCalls).toEqual([])
    } finally { await host.close() }
  })

  it('C1c 在 prepare 之前停止：0 发，prepare 钩子未到，租约 unsent，结局 aborted，不换线', async () => {
    const ac = new AbortController()
    let prepareHookCalls = 0
    const host = await makeGateHost({
      plan: (_call, index) => index === 0 ? official(() => true) : { route: 'go' },
      fieldProbe: () => { prepareHookCalls++ },
    })
    try {
      const original = host.double.prepareCall.bind(host.double)
      host.double.prepareCall = async (provider: string, model: string, signal?: AbortSignal) => {
        const prepared = await original(provider, model, signal)
        ac.abort(new Error('TEST_ONLY stop before prepare'))
        return prepared
      }
      const chunks = await host.run({ signal: ac.signal })
      expect(host.double.prepareCalls).toBe(1)
      expect(prepareHookCalls).toBe(0)
      expect(kindOf(chunks)).toBe('aborted')
      expect(host.wire.messagesFetches()).toBe(0)
      expect(host.double.requests).toEqual([])
      expect(host.wire.goFetches()).toBe(0)
      expect(host.router.calls).toHaveLength(1)
      expect(host.router.finished).toHaveLength(1)
      expect(host.router.finished[0]).toMatchObject({ endpointId: 'official-1', route: 'deepseek-api', result: { state: 'unsent' } })
      expect(host.brokenCalls).toEqual([])
    } finally { await host.close() }
  })
})

describe('atk032-c · C2 官方在答的时候关开关（LEAD-DECISIONS 4：在途一步说完，之后不再发）', () => {
  it('C2 在途答完（全文+stop），没发出的 0 发，之后不再走官方', async () => {
    let switchOn = true
    let held: ReturnType<typeof heldMessages> | undefined
    const host = await makeGateHost({
      // First request: call 0 -> official. Second request: call 1 -> official (misbehaving router still offers it) then call 2 -> GO.
      plan: (_call, index) => index <= 1 ? official(() => switchOn) : { route: 'go' },
      reply: (call) => {
        held = heldMessages(call.signal, 'INFLIGHT')
        return held.response
      },
    })
    try {
      const stream = host.start()
      let got = ''
      while (got !== 'INFLIGHT') {
        const step = await stream.iterator.next()
        if (step.done === true) break
        stream.chunks.push(step.value)
        if (step.value.type === 'text-delta') got += step.value.text
      }
      expect(got).toBe('INFLIGHT')
      switchOn = false // the user turns the official switch off while the answer streams
      held!.release('-DONE')
      const chunks = await stream.pump()
      expect(kindOf(chunks)).toBe('stop')
      expect(textOf(chunks)).toBe('INFLIGHT-DONE')
      expect(host.wire.messagesFetches()).toBe(1)
      expect(host.router.finished[0]).toMatchObject({ endpointId: 'official-1', route: 'deepseek-api', result: { state: 'ok' } })
      // Next request: router still offers an official lease, admit() says the switch is off -> 0 official fetches, GO answers.
      const next = await host.run()
      expect(kindOf(next)).toBe('stop')
      expect(textOf(next)).toBe('FROM-GO')
      expect(host.wire.messagesFetches()).toBe(1)
      expect(host.wire.goFetches()).toBe(1)
      expect(host.router.finished[1]).toMatchObject({ endpointId: 'official-1', route: 'deepseek-api', result: { state: 'unsent' } })
      expect(host.router.finished[2]).toMatchObject({ route: 'go', result: { state: 'ok' } })
      expect(host.brokenCalls).toEqual([])
    } finally { await host.close() }
  })
})

describe('atk032-c · C3 卸载/停用（消息层：在途租约与钩子）', () => {
  it('C3b 停用 live adapter 插件（在途有官方请求）：流立刻 aborted，租约 cancelled，0 换线重发，钩子撤空', async () => {
    let held: ReturnType<typeof heldMessages> | undefined
    const host = await makeGateHost({
      plan: (_call, index) => index === 0 ? official(() => true) : { route: 'go' },
      reply: (call) => {
        held = heldMessages(call.signal, 'PARTIAL')
        return held.response
      },
    })
    try {
      expect(host.gate.armed()).toBe(true)
      const stream = host.start()
      expect(await stream.readUntilText('PARTIAL')).toBe('PARTIAL')
      const pending = stream.pump()
      expect(host.wire.messagesFetches()).toBe(1)
      const took = stopwatch()
      await host.adapterFiber.dispose()
      const chunks = await pending
      const unloadMs = took()
      console.log(`[atk-c C3b] unload->finish ${unloadMs.toFixed(1)} ms kind=${String(kindOf(chunks))} state=${host.router.finished[0]?.result.state} armed=${host.gate.armed()}`)
      expect(kindOf(chunks)).toBe('aborted')
      expect(unloadMs).toBeLessThan(1000)
      expect(host.router.finished[0]).toMatchObject({ endpointId: 'official-1', route: 'deepseek-api', result: { state: 'cancelled' } })
      expect(host.wire.messagesFetches()).toBe(1)
      expect(host.wire.goFetches()).toBe(0)
      expect(host.gate.armed()).toBe(false)
      const registry = host.registry as unknown as { providers: Map<string, unknown>; headerProviders: Map<string, unknown> }
      expect(registry.providers.size).toBe(0)
      expect(registry.headerProviders.size).toBe(0)
    } finally { await host.close() }
  })
})

describe('atk032-c · C4 热重载（新实例比旧实例先注册）', () => {
  const handlers = (tag: string, calls: string[], exclude: boolean): MessagesGateHandlers => ({
    prepare: () => { calls.push(`${tag}:prepare`); return undefined },
    header: () => { calls.push(`${tag}:header`); return undefined },
    excludeLog: () => exclude,
  })

  it('C4 两个 MessagesGate 先后在同一扩展注册表武装：后到者因同名头冲突不武装；只有一套钩子；旧实例卸载后钩子撤空，后到者仍不武装（不会无闸门）', async () => {
    const home = await mkdtemp(join(tmpdir(), 'atk-c-c4-'))
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
    const ctx = new Context()
    try {
      await ctx.plugin(FakeExtensionRegistry)
      await ctx.plugin(EffectSessionLog)
      await settle()
      const registry = ctx.get('deepseekLlmApiExtensions') as FakeExtensionRegistry
      const log = ctx.get('sessionLogDeepSeek') as EffectSessionLog
      const notesA: unknown[] = []
      const notesB: unknown[] = []
      const callsA: string[] = []
      const callsB: string[] = []
      const gateA = new MessagesGate({ noteDiff: (kind, line, expected, observed) => notesA.push({ kind, line, expected, observed }) })
      const gateB = new MessagesGate({ noteDiff: (kind, line, expected, observed) => notesB.push({ kind, line, expected, observed }) })

      // Old instance registers first and is armed.
      const fiberA = await ctx.plugin({ name: 'atk-gate-old', apply: (scoped: Context) => { gateA.arm(scoped, handlers('A', callsA, true)) } })
      await settle()
      expect(gateA.armed()).toBe(true)
      expect([...log.exclusions].map(fn => fn())).toEqual([true])

      // New instance registers while the old one is still registered (the hot-reload race).
      const fiberB = await ctx.plugin({ name: 'atk-gate-new', apply: (scoped: Context) => { gateB.arm(scoped, handlers('B', callsB, false)) } })
      await settle()
      console.log('[atk-c C4] notesB', JSON.stringify(notesB), 'exclusions', log.exclusions.size)
      expect(gateB.armed()).toBe(false)
      expect(notesB).toEqual([{ kind: 'host_api_changed', line: 'deepseek-account', expected: 'ctx.deepseekLlmApiExtensions.register', observed: 'refused' }])
      // Only the old instance's hooks exist: its handlers run, the new instance's never do.
      const ac = new AbortController()
      const prepared = await registry.prepare({ hostname: 'api.deepseek.com', body: {}, sessionId: 's', signal: ac.signal })
      expect(prepared.fields).toEqual({})
      expect(registry.headers({ sessionId: 's' })).toEqual({})
      expect(callsA).toEqual(['A:prepare', 'A:header'])
      expect(callsB).toEqual([])
      // The refused new gate still mounted its session-log exclusion (always false outside any attempt) while its fiber lives.
      expect([...log.exclusions].map(fn => fn())).toEqual([true, false])

      // Old instance unloads: its hooks and its log exclusion are removed; the new gate is still unarmed (no unguarded state).
      await fiberA.dispose()
      await settle()
      expect(gateA.armed()).toBe(false)
      expect(gateB.armed()).toBe(false)
      expect([...log.exclusions].map(fn => fn())).toEqual([false])
      const callsBefore = [...callsA]
      await registry.prepare({ hostname: 'api.deepseek.com', body: {}, sessionId: 's', signal: ac.signal })
      registry.headers({ sessionId: 's' })
      expect(callsA).toEqual(callsBefore)
      expect(callsB).toEqual([])
      await fiberB.dispose()
      await settle()
      expect(log.exclusions.size).toBe(0)
    } finally {
      await ctx.fiber.dispose().catch(() => {})
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    }
  })
})

describe('atk032-c · C6 闸门拒绝与用户停止同时发生（同一个 tick）', () => {
  for (const [label, abortDelay] of [['finish{aborted} 先到', 0], ['STREAM_STOPPED 先到', 3]] as const) {
    it(`C6（${label}）用户停止优先：结局 aborted，0 发，不换线`, async () => {
      const ac = new AbortController()
      const host = await makeGateHost({
        plan: (_call, index) => index === 0
          ? official(() => { ac.abort(new Error('TEST_ONLY user stop same tick')); return false })
          : { route: 'go' },
        abortDelay,
      })
      try {
        const chunks = await host.run({ signal: ac.signal })
        console.log(`[atk-c C6 ${label}] kind=${String(kindOf(chunks))} failure=${JSON.stringify(failureOf(chunks))}`)
        expect(kindOf(chunks)).toBe('aborted')
        expect(failureOf(chunks)?.code).toBe('ABORTED')
        // Proves which arrival order actually won: the adapter's own ABORTED vs the user-stop reason carried by STREAM_STOPPED.
        expect(failureOf(chunks)?.message).toBe(abortDelay === 0 ? 'DeepSeek Messages request aborted' : 'TEST_ONLY user stop same tick')
        expect(host.wire.messagesFetches()).toBe(0)
        expect(host.wire.goFetches()).toBe(0)
        expect(host.router.calls).toHaveLength(1)
        expect(host.router.finished).toHaveLength(1)
        expect(host.router.finished[0]).toMatchObject({ endpointId: 'official-1', route: 'deepseek-api', result: { state: 'unsent' } })
        expect(host.brokenCalls).toEqual([])
      } finally { await host.close() }
    })
  }
})

describe('atk032-c · C7 STREAM_STOPPED 与 finish{aborted} 两种到达顺序（fetch 拒绝前加或不加 setImmediate）', () => {
  for (const [order, abortDelay] of [['finish{aborted}-first', 0], ['STREAM_STOPPED-first', 3]] as const) {
    it(`C7 ${order} · NOT_ADMITTED：换线，GO 答完，官方 0 发`, async () => {
      let rawSettledAt: number | undefined
      let goAt: number | undefined
      const host = await makeGateHost({
        plan: (_call, index) => index === 0 ? official(() => false) : { route: 'go' },
        abortDelay,
        goReply: (call) => { goAt = performance.now(); return goText(String(call.body['model'] ?? GO.model), 'FROM-GO') },
      })
      try {
        // Wrap the physical stream to time when the refused official attempt settles vs when the handover GO fetch starts.
        const originalPrepare = host.double.prepareCall.bind(host.double)
        host.double.prepareCall = async (provider: string, model: string, signal?: AbortSignal) => {
          const prepared = await originalPrepare(provider, model, signal)
          return {
            model: prepared.model,
            stream: (o: GenerateOptions) => {
              const inner = prepared.stream(o)[Symbol.asyncIterator]()
              return (async function* () {
                try {
                  while (true) {
                    const step = await inner.next()
                    if (step.done === true) return
                    yield step.value
                  }
                } finally {
                  if (rawSettledAt === undefined) rawSettledAt = performance.now()
                }
              })()
            },
          }
        }
        const chunks = await host.run()
        await within(1_000, () => rawSettledAt !== undefined) // 被丢下的那条流自己收尾；先后次序在下面看
        console.log(`[atk-c C7 NOT_ADMITTED ${order}] kind=${String(kindOf(chunks))} text=${textOf(chunks)} goAt=${goAt?.toFixed(1)} rawSettledAt=${rawSettledAt?.toFixed(1)}`)
        // Proves the arrival order: with no delay the source settles before the GO handover starts; with setImmediate the
        // STREAM_STOPPED timeout wins and the abandoned source only settles after the GO fetch already began.
        expect(goAt).toBeDefined()
        expect(rawSettledAt).toBeDefined()
        if (abortDelay === 0) expect(rawSettledAt!).toBeLessThanOrEqual(goAt!)
        else expect(rawSettledAt!).toBeGreaterThan(goAt!)
        expect(kindOf(chunks)).toBe('stop')
        expect(textOf(chunks)).toBe('FROM-GO')
        expect(host.wire.messagesFetches()).toBe(0)
        expect(host.double.requests).toEqual([])
        expect(host.wire.goFetches()).toBe(1)
        expect(host.router.calls).toHaveLength(2)
        expect(host.router.finished.map(entry => [entry.endpointId, entry.result.state])).toEqual([
          ['official-1', 'unsent'], ['go-2', 'ok'],
        ])
        expect(host.brokenCalls).toEqual([])
      } finally { await host.close() }
    })

    it(`C7 ${order} · CLOSED（用户在 gate header 前停止）：结束 aborted，不换线，官方 0 发`, async () => {
      const ac = new AbortController()
      const host = await makeGateHost({
        plan: (_call, index) => index === 0 ? official(() => true) : { route: 'go' },
        abortDelay,
        // Registered before the gate's header provider: aborts the logical call, then the gate's header sees a.signal.aborted -> CLOSED.
        beforeGateHeader: () => { ac.abort(new Error('TEST_ONLY user stop before gate header')) },
      })
      try {
        const chunks = await host.run({ signal: ac.signal })
        console.log(`[atk-c C7 CLOSED ${order}] kind=${String(kindOf(chunks))} failure=${JSON.stringify(failureOf(chunks))}`)
        expect(kindOf(chunks)).toBe('aborted')
        expect(failureOf(chunks)?.code).toBe('ABORTED')
        // Proves which arrival order actually won (adapter ABORTED vs the user-stop reason carried by STREAM_STOPPED).
        expect(failureOf(chunks)?.message).toBe(abortDelay === 0 ? 'DeepSeek Messages request aborted' : 'TEST_ONLY user stop before gate header')
        expect(host.wire.messagesFetches()).toBe(0)
        expect(host.double.requests).toEqual([])
        expect(host.wire.goFetches()).toBe(0)
        expect(host.router.calls).toHaveLength(1)
        expect(host.router.finished).toHaveLength(1)
        expect(host.router.finished[0]).toMatchObject({ endpointId: 'official-1', route: 'deepseek-api', result: { state: 'unsent' } })
        expect(host.brokenCalls).toEqual([])
      } finally { await host.close() }
    })
  }
})
