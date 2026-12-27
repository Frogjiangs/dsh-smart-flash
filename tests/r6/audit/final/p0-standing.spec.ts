/** a-plus final polish · the standing P0 set (lock 1 of policy item 3): the five audit-a-opus P0s and audit-a's R1, each
 * turned from [REPRO] into an assertion of the fixed behaviour, plus the win-compat contracts that only show end to end
 * (a bad key says where to fix it; a dead network is reported within 15 s). Real a-plus plugin, real DSH loop, pi-ai
 * and llm-retry, every upstream an in-memory fake (rig.ts). Red on the a-plus tree the audits read (see
 * internal-test-fixture and audit-a/run-a-plus.txt), green here. */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { until as clockUntil } from '../../clock.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { OFFICIAL_BALANCE_ROUTE } from '../../../../subscription/channels.ts'
import { WAIT } from '../../../../subscription/lines.ts'
import { LocalEndpointStore } from '../../../../src/endpoint-store.ts'
import { defaultEndpoints, type EndpointPlan } from '../../../../src/endpoints.ts'
import { byLine, deaf, midDrop, rig, status, text } from './rig.ts'

const SAVED = { ...WAIT }
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
  WAIT.restMs = 20; WAIT.restMaxMs = 200; WAIT.attendedMs = 4_000; WAIT.unattendedMs = 4_000
})
afterEach(() => { vi.useRealTimers(); Object.assign(WAIT, SAVED) })
const open: Array<{ close(): Promise<void> }> = []
afterEach(async () => { vi.useRealTimers(); await Promise.all(open.splice(0).map(r => r.close())) })
async function boot(...a: Parameters<typeof rig>) {
  const r = await rig(...a)
  const rawTurn = r.turn
  r.turn = async (agent, value) => {
    let done = false
    const p = rawTurn(agent, value).finally(() => { done = true })
    await clockUntil(() => done, 60_000)
    return await p
  }
  open.push(r)
  return r
}
const RESUME = 'The Harness was restarted while you were working in this session. The user wants you to continue the previous work.'
const autoResume = () => createUserMessage({ source: { kind: 'session-auto-resume' } as never, content: [{ type: 'text', text: RESUME }] })
const subsRefuse = (paid = 'paid') => (call: { line: string; model: string }) =>
  call.line === 'deepseek' ? text(call.model, paid) : status(429, 'Too many concurrent requests')

describe('P0-A · T3 work never pays, with or without the Bridge', () => {
  it('a t3-* session DSH resumed after a restart (no Bridge token) waits for subscriptions instead of paying', async () => {
    const r = await boot(subsRefuse())
    await r.create('owner-main')
    await r.setOfficial('owner-main', true)
    const orphan = await r.create('t3-orphan-resume')
    await r.turn(orphan, autoResume())
    expect(byLine(r.calls, 'deepseek')).toBe(0)
    expect(byLine(r.calls, 'go') + byLine(r.calls, 'ollama')).toBeGreaterThan(0)
  }, 30_000)
  it('a subagent of an orphan t3-* session does not pay either', async () => {
    const r = await boot(subsRefuse())
    await r.create('owner-main')
    await r.setOfficial('owner-main', true)
    await r.create('t3-orphan-parent')
    const child = await r.create('orphan-child', { origin: 'subagent', parentSession: 't3-orphan-parent' })
    await r.turn(child, 'SUB: wake up')
    expect(byLine(r.calls, 'deepseek')).toBe(0)
  }, 30_000)
  it('P1: observeDispatch(…, {subscriptionOnly:true}) really restricts the session to subscription lines', async () => {
    const r = await boot(subsRefuse())
    await r.create('owner-main')
    await r.setOfficial('owner-main', true)
    const w = await r.create('t3-observed')
    const stop = r.service().observeDispatch('t3-observed', () => {}, { subscriptionOnly: true })
    await r.turn(w, 'T3 job step')
    stop()
    expect(byLine(r.calls, 'deepseek')).toBe(0)
  }, 30_000)
  it('control: the owner\'s own conversation still overflows to the official balance when subscriptions refuse', async () => {
    const r = await boot(subsRefuse())
    const owner = await r.create('owner-main')
    await r.setOfficial('owner-main', true)
    await r.turn(owner, 'my own question')
    expect(byLine(r.calls, 'deepseek')).toBe(1)
  }, 30_000)
})

describe('P0-B + R1 · a step is sent to the official line at most once, whatever DSH does on the redo', () => {
  it('official broke mid-answer, DSH redid the step with a refreshed runtime context: the redo is not paid', async () => {
    let official = 0
    const r = await boot(call => {
      if (call.line !== 'deepseek') return status(429, 'Too many concurrent requests')
      official++
      return official === 1 ? midDrop(call.model) : text(call.model, 'second paid answer')
    }, { runtimeContext: true, retry: true })
    await r.create('owner-main')
    await r.setOfficial('owner-main', true)
    let clock = 1
    const sp = (r.ctx as unknown as { get(n: string): { context(c: object): () => void } }).get('systemPrompt')
    const unregister = sp.context({ name: 'final:clock', order: 1, text: () => `Current time: tick ${clock}` })
    const a = await r.create('user-main')
    const stopShift = r.ctx.on('session/event', (_s, e) => { if (e.type === 'assistant/attempt') clock++ })
    try { await r.turn(a, 'please do the task') } finally {
      stopShift()
      unregister()
    }
    expect(official).toBe(1)
  }, 30_000)
  it('R1: official breaks, the redo breaks on Go, the second redo still does not go back to the official line', async () => {
    // audit-a R1's timing: Go is still resting when DSH redoes the step (its backoff is 250 ms to 1 s).
    WAIT.restMs = 1_500
    WAIT.restMaxMs = 3_000
    let go = 0
    let official = 0
    const r = await boot(call => {
      if (call.line === 'deepseek') {
        official++
        return official === 1 ? midDrop(call.model) : text(call.model, 'billed twice')
      }
      if (call.line === 'go') {
        go++
        return go === 1 ? status(503, 'unavailable') : midDrop(call.model)
      }
      return status(429, 'busy')
    }, { retry: true, drop: ['ollama-cloud'] })
    await r.create('owner-main')
    await r.setOfficial('owner-main', true)
    const a = await r.create('user-main')
    await r.turn(a, 'task')
    expect(official).toBe(1)
    expect(go).toBeGreaterThanOrEqual(2)
  }, 30_000)
})

describe('P0-C · T3 cannot pin the owner\'s session to the official balance', () => {
  it('bridge_route(pick=deepseek-api) by T3 is refused and the owner\'s next message stays on Go', async () => {
    const r = await boot(call => text(call.model, `answer-from-${call.line}`))
    const a = await r.create('owner-main')
    await r.setOfficial('owner-main', true)
    expect(() => r.service().pick('owner-main', OFFICIAL_BALANCE_ROUTE, 't3')).toThrow()
    await r.turn(a, 'my own question')
    expect(byLine(r.calls, 'deepseek')).toBe(0)
    expect(byLine(r.calls, 'go')).toBe(1)
  }, 30_000)
})

describe('P0-D · the official switch can always be turned off', () => {
  it('with a deleted Ollama provider still enabled in the plan', async () => {
    let refuseGo = true
    const r = await boot(call => call.line === 'go' && refuseGo ? status(429, 'busy') : text(call.model, `from-${call.line}`))
    const a = await r.create('owner-main')
    await r.setOfficial('owner-main', true)
    delete r.providers['ollama-cloud']
    r.ctx.emit('settings/document-updated' as never, 'llm-pi-ai' as never, 2 as never)
    await r.setOfficial('owner-main', false)
    const v = r.service().view('owner-main')
    expect(v.channels.find((c: { id: string }) => c.id === OFFICIAL_BALANCE_ROUTE)?.enabled).toBe(false)
    refuseGo = false
    await r.turn(a, 'after I switched official off')
    expect(byLine(r.calls, 'deepseek')).toBe(0)
  }, 30_000)
  it('with a legacy official-1 row left enabled in the store', async () => {
    const r = await boot(subsRefuse(), {
      seed: dir => {
        mkdirSync(dir, { recursive: true })
        const base = defaultEndpoints()
        const plan: EndpointPlan = {
          revision: 0,
          groups: [...base.groups, { id: 'deepseek-api-main', route: OFFICIAL_BALANCE_ROUTE, label: '默认账号', limit: 4 }],
          endpoints: [
            ...base.endpoints.map(e => e.route === 'go' ? { ...e, providerRef: 'opencode-go' } : e.route === 'ollama' ? { ...e, providerRef: 'ollama-cloud' } : e),
            {
              id: 'deepseek-api-1', label: 'DeepSeek 官方余额', route: OFFICIAL_BALANCE_ROUTE, group: 'deepseek-api-main', limit: 4,
              enabled: true, paidApproved: true, providerRef: 'deepseek',
            },
          ],
        }
        new LocalEndpointStore(join(dir, 'endpoints.sqlite'), plan).close()
      },
    })
    const a = await r.create('owner-main')
    await r.setOfficial('owner-main', false)
    await r.turn(a, 'hello')
    expect(byLine(r.calls, 'deepseek')).toBe(0)
  }, 30_000)
})

describe('win-compat · what the user sees end to end', () => {
  it('a bad Go key with Ollama there: the step goes on on Ollama, and Go\'s row says where to fix the key', async () => {
    const r = await boot(call => call.line === 'go' ? status(401, 'invalid api key') : text(call.model, `from-${call.line}`))
    const a = await r.create('owner-main')
    await r.turn(a, 'hello')
    expect(byLine(r.calls, 'ollama')).toBe(1)
    const go = r.service().view('owner-main').endpoints.find((e: { route: string }) => e.route === 'go')
    expect(go).toMatchObject({ state: 'cooldown', checkState: 'fail' })
    expect(go.reason).toMatch(/设置 → 模型/)
  }, 30_000)
  it('a bad key on the only line: the error names the place to fix it (设置 → 模型) at once, not after two minutes', async () => {
    const r = await boot(call => call.line === 'go' ? status(401, 'invalid api key') : text(call.model), { drop: ['ollama-cloud'] })
    const a = await r.create('owner-main')
    const t0 = Date.now()
    const { events } = await r.turn(a, 'hello')
    expect(Date.now() - t0).toBeLessThan(3_000)
    expect(byLine(r.calls, 'go')).toBe(1)
    expect(JSON.stringify(events)).toMatch(/设置 → 模型/)
  }, 30_000)
  it('every line silent (network down): the user\'s message ends with a network hint within 15 s', async () => {
    // r2 (SPEC P4): down means the lines' own services do not answer either (their quota readings fail).
    const r = await boot(call => deaf(call.model), { quotaDown: true })
    const a = await r.create('owner-main')
    const t0 = Date.now()
    const { events } = await r.turn(a, 'first message while offline')
    const ms = Date.now() - t0
    expect(ms).toBeLessThan(15_000)
    expect(JSON.stringify(events)).toMatch(/网络/)
  }, 30_000)
})
