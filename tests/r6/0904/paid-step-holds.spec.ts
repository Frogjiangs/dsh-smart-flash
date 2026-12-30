import { describe, expect, it } from 'vitest'
import { ACCOUNT_HOST, ACCOUNT_PROVIDER, type MessagesGateHandlers } from '../../../subscription/account-line.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { handoverFailure } from '../../../subscription/endings.ts'
import { LIVE_CODES, safeFailure } from '../../../subscription/failures.ts'
import type { Live, LiveAttempt } from '../../../subscription/live-state.ts'
import type { PaidSteps } from '../../../subscription/paid-steps.ts'
import { gateKey, installSendGate } from '../../../subscription/send-gate.ts'
import { judge } from '../../../subscription/send-helpers.ts'

/** Exercise both entry points with no provider or network. The paid lease was handed out before another window acted. */
function hold(messages: boolean, ledger: PaidSteps, wrongAddress = false) {
  const stop = new AbortController(), sessionId = 'test-window', signal = stop.signal
  const address = 'https://api.deepseek.com/v1', model = 'deepseek-flash', provider = messages ? ACCOUNT_PROVIDER : 'deepseek'
  const attempt = {
    lease: { provider, model, route: 'deepseek-api', baseURL: address, admit: () => true, paidApproved: true },
    stop, signal, scope: { signal: new AbortController().signal }, request: { maxTokens: 8, reasoningEffort: 'off' },
    sessionId, step: 'one', headerCalls: 0, approved: false, key: gateKey(provider, model, sessionId),
  } as unknown as LiveAttempt
  let extension!: MessagesGateHandlers, headers!: (req: object, hdr: object, next: () => Headers) => Headers
  const live = { ctx: { on(_event: string, h: typeof headers) { headers = h } }, attempts: new Set([attempt]),
    context: { getStore: () => attempt }, registry: DEFAULT_REGISTRY,
    hooks: { messagesGate: { arm(_ctx: unknown, h: MessagesGateHandlers) { extension = h } } },
    ledger, isPaid: () => true } as unknown as Live
  const gate = installSendGate(live)
  if (messages) {
    expect(extension.prepare({ hostname: ACCOUNT_HOST, body: { model, max_tokens: 8, stream: true, thinking: { type: 'disabled' } }, sessionId, signal })).toBeUndefined()
    extension.header({ sessionId, signal })
    expect(signal.aborted).toBe(true)
  } else {
    const req = { provider, model, sessionId, baseURL: wrongAddress ? address + '/other' : address }
    expect(() => headers(req, {}, () => new Headers())).toThrow()
  }
  expect(attempt.approved).toBe(false)
  const f = gate.gateFailure(attempt)!
  const verdict = judge(live, attempt, f, false, false, true)
  return { f, verdict, finish: gate.gateFinish(attempt), live, attempt }
}

describe.each([true, false])('local payment holds, Messages=%s', messages => {
  it.each(['marked', 'concurrent', 'busy'])('distinguishes %s from a provider outage', reason => {
    let attempts = 0
    const ledger = {
      has: () => reason === 'marked' || (reason === 'concurrent' && attempts > 0),
      add() { attempts++; throw Error('synthetic journal failure') },
    }
    const { f, verdict, finish, live, attempt } = hold(messages, ledger)
    expect(f.code).toBe(LIVE_CODES.UNVERIFIED)
    expect(attempts).toBe(reason === 'marked' ? 0 : 1)
    expect(verdict.state).toBe('unsent')
    expect(judge(live, attempt, f, true, false, true).again).toBe(false)
    expect(judge(live, attempt, f, false, true, true).again).toBe(false)
    const prior = { finish, route: 'deepseek-api', endpointId: 'official' }
    const result = handoverFailure(prior, { type: 'finish', reason: { kind: 'error', failure: { code: LIVE_CODES.NO_ROUTE, message: 'No other route' } } })
    if (result.reason.kind !== 'error') throw Error('Expected a refusal')
    for (const failure of [f, result.reason.failure]) {
      const zh = safeFailure(failure).message, en = safeFailure(failure, [], [], 'en').message
      expect(zh).toContain('本窗口没有发送')
      expect(zh).toContain(reason === 'busy' ? '保存付款记录' : '其他窗口')
      expect(zh).not.toMatch(/技术细节|重启|故障|synthetic/)
      expect(en).toMatch(reason === 'busy' ? /save the payment record/i : /another window/i)
      expect(en).not.toMatch(/restart|technical details|synthetic|[\u4e00-\u9fff]/i)
    }
  })
})

it('keeps a genuine route rejection separate', () => {
  const { f, verdict } = hold(false, { has: () => false, add() { throw Error('unreachable') } }, true)
  expect(f.code).toBe(LIVE_CODES.ENDPOINT)
  expect(verdict).toMatchObject({ state: 'refused', exclude: true })
})
