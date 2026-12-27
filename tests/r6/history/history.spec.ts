/** F02 · history.ts: which route an unfinished turn must continue on, and what each route may see. */
import { describe, expect, it } from 'vitest'
import { createUserMessage, type RequestMessage } from '@deepseek-ai/dsh-llm'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { analyzeHistory, isPrompt, liveFinish, projectLiveHistory, readLiveReplay } from '../../../subscription/history.ts'
import { GO, OLLAMA } from './fixture.ts'
import {
  call, developer, injected, live, native, piState, prompt, reasoning, result, runtimeContext, switchNotice, system, words,
} from './messages.ts'

const goStep = live('go', [reasoning('GO-THINKING'), call('call_go_1')])
const goTurn: RequestMessage[] = [system('SYSTEM'), prompt('PROMPT'), goStep, result('call_go_1', 'RESULT')]
const pinGo = (index: number, need: 'tool' | 'reasoning') => ({ pin: { provider: GO.provider, model: GO.model, index, need } })

describe('analyzeHistory: open tool chains keep their route across injected context', () => {
  it('baseline: the unfinished turn pins the route of its latest reasoning step', () => {
    expect(analyzeHistory(goTurn)).toEqual(pinGo(2, 'reasoning'))
  })

  it.each([
    ['runtime-context snapshot', runtimeContext('<system-reminder>cwd changed</system-reminder>')],
    ['model switch notice', switchNotice('[model changed: …]')],
    ['context plugin message of its own kind', injected('f02-context-plugin', '<system-reminder>plugin context</system-reminder>')],
    ['agent relay', injected('agent-message', 'relayed text')],
  ])('%s after the tool result: still pinned to the producing route', (_name, message) => {
    expect(analyzeHistory([...goTurn, message])).toEqual(pinGo(2, 'tool'))
  })

  it('several injected messages, developer and system updates in between: still pinned', () => {
    const history = [...goTurn, developer('tool added'), switchNotice('switch'), system('SYSTEM-UPDATE'), runtimeContext('ctx')]
    expect(analyzeHistory(history)).toEqual(pinGo(2, 'tool'))
  })

  it('a prompt ends the chain: a new or steering prompt is not pinned (unchanged)', () => {
    expect(analyzeHistory([...goTurn, prompt('NEXT')])).toEqual({})
    expect(analyzeHistory([...goTurn, runtimeContext('ctx'), prompt('NEXT')])).toEqual({})
    expect(analyzeHistory([...goTurn, prompt('NEXT'), runtimeContext('ctx')])).toEqual({})
  })

  it('one-shot input without a source and Host RPC prompts are prompts', () => {
    const oneShot = { role: 'user', content: [{ type: 'text', text: 'one-shot' }] } as RequestMessage
    const rpc = createUserMessage({ source: { kind: 'user', rpcId: 'rpc-1' } as never, content: [{ type: 'text', text: 'rpc' }] })
    expect(isPrompt(oneShot)).toBe(true)
    expect(isPrompt(rpc)).toBe(true)
    expect(isPrompt(runtimeContext('x'))).toBe(false)
    expect(analyzeHistory([...goTurn, oneShot])).toEqual({})
    expect(analyzeHistory([...goTurn, rpc])).toEqual({})
  })

  it('a completed answer closes the chain: context after it pins nothing', () => {
    const answered = [...goTurn, live('go', [words('ANSWER')])]
    expect(analyzeHistory([...answered, injected('subagent-settled', 'subagent done')])).toEqual({})
    expect(analyzeHistory([...answered, runtimeContext('a'), live('go', [reasoning('r'), words('ANSWER-2')]), runtimeContext('b')])).toEqual({})
  })

  it('the latest open step decides, even on another route', () => {
    const ollamaStep = live('ollama', [call('call_ol_2')])
    const history = [...goTurn, runtimeContext('a'), ollamaStep, result('call_ol_2', 'R2'), runtimeContext('b')]
    expect(analyzeHistory(history)).toEqual({ pin: { provider: OLLAMA.provider, model: OLLAMA.model, index: 5, need: 'tool' } })
  })

  it('a step without a route record replays neutrally; the earlier recorded step of the same chain decides', () => {
    const unrecorded = native(LIVE_PROVIDER, LIVE_MODEL, [call('call_x')])
    const history = [...goTurn, runtimeContext('a'), unrecorded, result('call_x', 'RX'), runtimeContext('b')]
    expect(analyzeHistory(history)).toEqual(pinGo(2, 'tool'))
    // Same chain without the injected messages: the rule was already this one.
    expect(analyzeHistory([...goTurn, unrecorded, result('call_x', 'RX')])).toEqual(pinGo(2, 'reasoning'))
  })

  it('a native step behind a model switch notice pins the native provider and model', () => {
    const nativeGo = native(GO.provider, GO.model, [reasoning('NATIVE'), call('call_n')], piState('go', [reasoning('NATIVE'), call('call_n')]))
    const history = [prompt('P'), nativeGo, result('call_n', 'R'), switchNotice('[model changed]')]
    expect(analyzeHistory(history)).toEqual({ pin: { provider: GO.provider, model: GO.model, index: 1, need: 'tool' } })
    const official = native('deepseek', 'deepseek-flash', [call('call_o')])
    expect(analyzeHistory([prompt('P'), official, result('call_o', 'R'), switchNotice('[model changed]')]))
      .toEqual({ pin: { provider: 'deepseek', model: 'deepseek-flash', index: 1, need: 'tool' } })
  })

  it('reasoning behind injected context is not echoed, so missing replay state no longer blocks; the tool still binds', () => {
    const noReplay = live('go', [reasoning('LOST'), call('call_nr')], { inner: false })
    expect(analyzeHistory([prompt('P'), noReplay, result('call_nr', 'R')]).blocked).toMatch(/no replay state/)
    expect(analyzeHistory([prompt('P'), noReplay, result('call_nr', 'R'), runtimeContext('ctx')]))
      .toEqual({ pin: { provider: GO.provider, model: GO.model, index: 1, need: 'tool' } })
  })

  it('mixed routes after mid-turn failover pin the latest route; simulated history still blocks', () => {
    const history = [prompt('P'), live('ollama', [reasoning('OL'), call('c1')]), result('c1', 'R1'), goStep, result('call_go_1', 'R2')]
    expect(analyzeHistory(history)).toEqual(pinGo(3, 'reasoning'))
    const simulated = native('sf-mock-go', 'deepseek-v4.1-flash', [words('simulated')])
    expect(analyzeHistory([prompt('P'), simulated, prompt('Q')]).blocked).toMatch(/simulated response/)
  })

  it('manual retry and host auto-resume user messages break the old route pin so Retry can switch lines', () => {
    const retry = createUserMessage({ source: { kind: 'retry', rpcId: 'rpc-r1' } as never, content: [] })
    const autoResume = createUserMessage({ source: { kind: 'session-auto-resume' } as never, content: [{ type: 'text', text: 'continue' }] })
    expect(isPrompt(retry)).toBe(true)
    expect(isPrompt(autoResume)).toBe(true)
    expect(analyzeHistory([...goTurn, retry])).toEqual({})
    expect(analyzeHistory([...goTurn, autoResume])).toEqual({})
  })

  it('never mutates or reorders the history', () => {
    const history = [...goTurn, runtimeContext('ctx'), developer('dev')]
    const before = JSON.stringify(history)
    analyzeHistory(history)
    expect(JSON.stringify(history)).toBe(before)
  })
})

describe('projectLiveHistory: only the producing route gets its private state back', () => {
  const history: RequestMessage[] = [
    system('SYSTEM'), prompt('PROMPT'), goStep, result('call_go_1', 'RESULT'),
    switchNotice('[model changed]'), runtimeContext('<system-reminder>ctx</system-reminder>'), developer('dev'),
  ]

  it('same provider and model: native source and replay state restored exactly; everything else is the same object', () => {
    const projected = projectLiveHistory(history, GO)
    expect(projected.restored).toBe(1)
    expect(projected.stripped).toBe(0)
    expect(projected.messages).toHaveLength(history.length)
    for (const [index, message] of history.entries()) {
      if (index === 2) continue
      expect(projected.messages[index]).toBe(message)
    }
    const restored = projected.messages[2]
    const record = readLiveReplay(goStep.source.replayState)!
    expect(restored).toMatchObject({ id: goStep.id, role: 'assistant', content: goStep.content })
    expect(restored?.role === 'assistant' && restored.source).toEqual({
      kind: 'model', provider: GO.provider, model: GO.model,
      replayState: { response: record.response.inner!.response, blocks: record.blocks },
    })
  })

  it('another route: provider-private state is removed, the real source and the content stay', () => {
    const projected = projectLiveHistory(history, OLLAMA)
    expect(projected.restored).toBe(0)
    expect(projected.stripped).toBe(1)
    const stripped = projected.messages[2]
    expect(stripped?.role === 'assistant' && stripped.source).toEqual({ kind: 'model', provider: GO.provider, model: GO.model })
    expect(stripped?.content).toEqual(goStep.content)
    expect(JSON.stringify(projected.messages)).not.toContain('resp-go-private')
    for (const index of [0, 1, 3, 4, 5, 6]) expect(projected.messages[index]).toBe(history[index])
  })

  it('a native step keeps its state only for its own provider and model', () => {
    const state = piState('go', [call('call_n')], 'resp-native-private')
    const nativeGo = native(GO.provider, GO.model, [call('call_n')], state)
    expect(projectLiveHistory([nativeGo], GO).messages[0]).toBe(nativeGo)
    for (const target of [OLLAMA, { provider: GO.provider, model: 'deepseek-v4.1-pro' }]) {
      const out = projectLiveHistory([nativeGo], target)
      expect(out.stripped).toBe(1)
      expect(JSON.stringify(out.messages)).not.toContain('resp-native-private')
    }
  })

  it('a malformed logical envelope carries no state anywhere', () => {
    const broken = native(LIVE_PROVIDER, LIVE_MODEL, [words('x')], { response: { kind: 'smart-flash-live', version: 99 } })
    const out = projectLiveHistory([broken], GO)
    expect(out.messages[0]?.role === 'assistant' && out.messages[0].source).toEqual({ kind: 'model', provider: LIVE_PROVIDER, model: LIVE_MODEL })
  })

  it('liveFinish: only a successful finish carries the logical envelope', () => {
    const origin = { provider: GO.provider, model: GO.model, route: 'go' as const, endpointId: 'go-1' }
    const state = piState('go', [words('x')])
    const ok = liveFinish({ type: 'finish', reason: { kind: 'stop' }, replayState: state }, origin)
    expect(readLiveReplay(ok.replayState)?.response).toMatchObject({ provider: GO.provider, model: GO.model, inner: { response: state.response } })
    expect('replayEpoch' in (readLiveReplay(ok.replayState)?.response ?? {})).toBe(false)
    const stamped = liveFinish({ type: 'finish', reason: { kind: 'stop' }, replayState: state }, { ...origin, replayEpoch: 'run-1:3' })
    const parsed = readLiveReplay(stamped.replayState)
    expect(parsed?.response.replayEpoch).toBe('run-1:3')
    expect(JSON.stringify(parsed?.response.inner?.response)).not.toContain('run-1:3')
    // 0.6.1 / 0.6.5 向下兼容：旧版仅校验核心字段且透传 inner.response，无损忽略可选 replayEpoch。
    const raw = stamped.replayState as { response: Record<string, unknown>; blocks?: unknown[] }
    expect(raw.response['kind'] === 'smart-flash-live' && raw.response['version'] === 1
      && typeof raw.response['provider'] === 'string' && typeof raw.response['model'] === 'string'
      && typeof raw.response['endpointId'] === 'string' && typeof raw.response['inner'] === 'object').toBe(true)
    expect(readLiveReplay({ response: { ...raw.response, replayEpoch: '' } })).toBeUndefined()
    expect(readLiveReplay({ response: { ...raw.response, replayEpoch: 123 } })).toBeUndefined()
    const failed = liveFinish({ type: 'finish', reason: { kind: 'error', failure: { code: 'X', message: 'x' } }, replayState: state }, origin)
    expect(failed.replayState).toBeUndefined()
  })

  it('projectLiveHistory caches canReplayFrom/canReplaySame per (endpointId, provider, replayEpoch) and returns restored origins', () => {
    const state = piState('go', [reasoning('T'), call('c1')])
    const mk = (epoch: string) => native(LIVE_PROVIDER, LIVE_MODEL, [reasoning(`T-${epoch}`), call('c1')],
      liveFinish({ type: 'finish', reason: { kind: 'tool-calls' }, replayState: state },
        { provider: GO.provider, model: GO.model, route: 'go', endpointId: 'go-1', replayEpoch: epoch }).replayState)
    const crossCalls: (string | undefined)[] = []
    const cross = projectLiveHistory([mk('run:0'), mk('run:0'), mk('run:1'), mk('run:1')], {
      provider: 'my-other-go', model: GO.model, route: 'go',
      canReplayFrom: origin => { crossCalls.push(origin.replayEpoch); return origin.replayEpoch === 'run:1' },
    })
    expect(crossCalls).toEqual(['run:0', 'run:1'])
    expect(cross.stripped).toBe(2)
    expect(cross.restored).toBe(2)
    expect(cross.origins?.map(o => o.replayEpoch)).toEqual(['run:1'])

    const sameCalls: (string | undefined)[] = []
    const same = projectLiveHistory([mk('run:0'), mk('run:0'), mk('run:1'), mk('run:1')], {
      provider: GO.provider, model: GO.model, route: 'go',
      canReplaySame: origin => { sameCalls.push(origin.replayEpoch); return origin.replayEpoch === 'run:1' },
    })
    expect(sameCalls).toEqual(['run:0', 'run:1'])
    expect(same.stripped).toBe(2)
    expect(same.restored).toBe(2)
    expect(same.origins?.map(o => o.replayEpoch)).toEqual(['run:1'])
  })
})
