/** K1 · account-line: constants, provider choice, thinking effort, wallet meter, Messages gate arming, account line. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { APP_IDENTITY } from '@deepseek-ai/dsh-llm'
import {
  ACCOUNT_HOST, ACCOUNT_MODEL, ACCOUNT_PROVIDER, ACCOUNT_URL, GATE_FIELD, GATE_HEADER,
  MESSAGES_PROVIDERS, MessagesGate, abortPropagates, createAccountLine,
  officialProvider, walletMeter,
  type MessagesGateHandlers, type MessagesGateLike,
} from '../../../subscription/account-line.ts'

const fetched: string[] = []
const contexts: Context[] = []
const track = (ctx: Context): Context => { contexts.push(ctx); return ctx }
const settle = async () => {
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  await new Promise<void>(resolve => setTimeout(resolve, 0))
}

beforeEach(() => {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input)
    fetched.push(url)
    throw new Error('TEST_ONLY unexpected fetch ' + url)
  })
})

afterEach(async () => {
  for (const ctx of contexts.splice(0)) { try { await ctx.fiber.dispose() } catch { /* TEST_ONLY */ } }
  vi.unstubAllGlobals()
  expect(fetched, 'K1 account-line makes no network request').toEqual([])
  fetched.length = 0
})

class FakeExt extends Service {
  registers: { field: string; provider: { prepare: (request: unknown) => unknown } }[] = []
  headers: { name: string; provider: { value: (request: unknown) => unknown } }[] = []
  undos = 0
  readonly failHeader: boolean
  constructor(ctx: Context, config: { failHeader?: boolean } = {}) {
    super(ctx, 'deepseekLlmApiExtensions')
    this.failHeader = config.failHeader === true
  }
  register(field: string, provider: { prepare: (request: unknown) => unknown }): () => void {
    this.registers.push({ field, provider })
    return () => { this.undos++ }
  }
  registerHeader(name: string, provider: { value: (request: unknown) => unknown }): void {
    if (this.failHeader) throw new Error('TEST_ONLY registerHeader refused')
    this.headers.push({ name, provider })
  }
}

class FakeLog extends Service {
  exclusions: (() => boolean)[] = []
  readonly fail: boolean
  constructor(ctx: Context, config: { fail?: boolean } = {}) {
    super(ctx, 'sessionLogDeepSeek')
    this.fail = config.fail === true
  }
  registerExclusion(fn: () => boolean): void {
    if (this.fail) throw new Error('TEST_ONLY registerExclusion refused')
    this.exclusions.push(fn)
  }
}

class FakeLlm extends Service {
  providers: { id: string }[]
  constructor(ctx: Context, config: { providers?: string[] } = {}) {
    super(ctx, 'llm')
    this.providers = (config.providers ?? [ACCOUNT_PROVIDER]).map(id => ({ id }))
  }
  listProviders() { return this.providers }
}

function stateFeed() {
  const buffer: unknown[] = []
  let done = false
  let wake: (() => void) | undefined
  const notify = () => { const w = wake; wake = undefined; w?.() }
  return {
    push(update: unknown) { buffer.push(update); notify() },
    end() { done = true; notify() },
    async *stream(signal: AbortSignal): AsyncIterable<unknown> {
      const onAbort = () => notify()
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        while (true) {
          if (buffer.length > 0) { yield buffer.shift(); continue }
          if (done || signal.aborted) return
          await new Promise<void>(resolve => {
            wake = resolve
            if (buffer.length > 0 || done || signal.aborted) { wake = undefined; resolve() }
          })
        }
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    },
  }
}

class FakeAccount extends Service {
  feed = stateFeed()
  balanceCalls: unknown[] = []
  getBalanceImpl: (meta: unknown) => Promise<unknown> = async () => ({ status: 'ready', value: [], bonusWallets: [] })
  constructor(ctx: Context) { super(ctx, 'deepseekAccount') }
  watchState(signal: AbortSignal) { return this.feed.stream(signal) }
  getBalance(meta: unknown): Promise<unknown> {
    this.balanceCalls.push(meta)
    return this.getBalanceImpl(meta)
  }
}

function handlers(): MessagesGateHandlers {
  return { prepare: () => undefined, header: () => undefined, excludeLog: () => false }
}

function noteRecorder(): { notes: unknown[][]; noteDiff: (kind: string, line: string, expected: string, observed: string) => void } {
  const notes: unknown[][] = []
  return { notes, noteDiff: (kind, line, expected, observed) => { notes.push([kind, line, expected, observed]) } }
}

function accountHost(options: { enabled?: boolean; adapter?: boolean; gateArmed?: boolean; onChange?: () => void } = {}) {
  const ctx = track(new Context())
  const llm = new FakeLlm(ctx, { providers: options.adapter === false ? [] : [ACCOUNT_PROVIDER] })
  let gateArmed = options.gateArmed ?? true
  const gate: MessagesGateLike = { arm() {}, armed: () => gateArmed, broken() {} }
  const account = new FakeAccount(ctx)
  let enabled = options.enabled ?? true
  let changes = 0
  const line = createAccountLine(ctx, {
    gate,
    enabled: () => enabled,
    onChange: () => { changes++; options.onChange?.() },
  })
  return {
    ctx, llm, gate, account, line,
    changes: () => changes,
    setEnabled: (value: boolean) => { enabled = value },
    setGateArmed: (value: boolean) => { gateArmed = value },
  }
}

describe('K1 account-line constants and provider choice', () => {
  it('exposes the agreed constants', () => {
    expect(ACCOUNT_PROVIDER).toBe('deepseek-account')
    expect(ACCOUNT_MODEL).toBe('deepseek-flash')
    expect(ACCOUNT_URL).toBe('https://api.deepseek.com/anthropic')
    expect(ACCOUNT_HOST).toBe('api.deepseek.com')
    expect(MESSAGES_PROVIDERS.has('deepseek-account')).toBe(true)
    expect(GATE_HEADER).toBe('x-deepseek-harness-smart-flash-gate')
    expect(GATE_FIELD).toBe('model')
  })

  it('officialProvider table', () => {
    expect(officialProvider('deepseek', { deepseek: {} }, true)).toBe('deepseek')
    expect(officialProvider('deepseek', {}, true)).toBe('deepseek-account')
    expect(officialProvider('deepseek', {}, false)).toBeUndefined()
    expect(officialProvider(undefined, undefined, true)).toBe('deepseek-account')
    expect(officialProvider('deepseek-account', { deepseek: {} }, false)).toBeUndefined()
    expect(officialProvider('deepseek-account', { deepseek: {} }, true)).toBe('deepseek-account')
    expect(officialProvider('my-ds', {}, true)).toBeUndefined()
  })
})

describe('K1 abortPropagates', () => {
  it('is true on this Node', () => {
    expect(abortPropagates()).toBe(true)
  })
})

describe('K1 walletMeter', () => {
  it('treats signed-out and failed readings as errors, never as zero', () => {
    expect(() => walletMeter(null)).toThrow('ACCOUNT_SIGNED_OUT')
    expect(() => walletMeter(undefined)).toThrow('ACCOUNT_SIGNED_OUT')
    expect(() => walletMeter({ status: 'failed' })).toThrow('BALANCE_UNREADABLE')
  })

  it('adds recharge and bonus wallets per currency', () => {
    expect(walletMeter({
      status: 'ready', value: [{ currency: 'CNY', balance: '0' }], bonusWallets: [{ currency: 'CNY', balance: '0.00' }],
    })).toEqual({ eligible: false, reason: 'OFFICIAL_BALANCE_INSUFFICIENT', balanceCny: 0 })
    expect(walletMeter({
      status: 'ready', value: [{ currency: 'CNY', balance: '0' }], bonusWallets: [{ currency: 'CNY', balance: '3.5' }],
    })).toEqual({ eligible: true, balanceCny: 3.5 })
    expect(walletMeter({
      status: 'ready', value: [{ currency: 'CNY', balance: 'abc' }], bonusWallets: [],
    })).toEqual({ eligible: true, quotaUnknown: true })
    expect(walletMeter({
      status: 'ready', value: [{ currency: 'CNY', balance: '0' }, { currency: 'USD', balance: '2' }], bonusWallets: [],
    })).toEqual({ eligible: true, balanceCny: 0, balanceUsd: 2 })
  })
})

describe('K1 MessagesGate', () => {
  it('does not arm on an unchecked DSH even if both registration methods exist', async () => {
    const version = APP_IDENTITY.version
    APP_IDENTITY.version = '9.0.0'
    try {
      const ctx = track(new Context())
      await ctx.plugin(FakeExt, {})
      const rec = noteRecorder()
      const gate = new MessagesGate({ noteDiff: rec.noteDiff })
      gate.arm(ctx, handlers())
      await settle()
      expect(gate.armed()).toBe(false)
      expect(rec.notes).toEqual([['host_api_changed', 'deepseek-account', 'checked Messages send order', 'DSH 9.0.0']])
    } finally { APP_IDENTITY.version = version }
  })

  it('stays unarmed when the extension service is missing', async () => {
    const ctx = track(new Context())
    const gate = new MessagesGate()
    gate.arm(ctx, handlers())
    await settle()
    expect(gate.armed()).toBe(false)
  })

  it('disposes the first registration when registerHeader throws', async () => {
    const ctx = track(new Context())
    await ctx.plugin(FakeExt, { failHeader: true })
    const rec = noteRecorder()
    const gate = new MessagesGate({ noteDiff: rec.noteDiff })
    gate.arm(ctx, handlers())
    await settle()
    const ext = ctx.get('deepseekLlmApiExtensions') as FakeExt
    expect(gate.armed()).toBe(false)
    expect(ext.registers).toHaveLength(1)
    expect(ext.headers).toHaveLength(0)
    expect(ext.undos).toBe(1)
    expect(rec.notes.some(n => n[0] === 'host_api_changed')).toBe(true)
  })

  it('arms with both hooks and the log exclusion, then disarms when the extension plugin unloads', async () => {
    const ctx = track(new Context())
    await ctx.plugin(FakeLog, {})
    const extFiber = ctx.plugin(FakeExt, {})
    await extFiber
    const gate = new MessagesGate()
    gate.arm(ctx, handlers())
    await settle()
    expect(gate.armed()).toBe(true)
    const ext = ctx.get('deepseekLlmApiExtensions') as FakeExt
    expect(ext.registers).toHaveLength(1)
    expect(ext.registers[0]!.field).toBe(GATE_FIELD)
    expect(ext.registers[0]!.provider.prepare({})).toBeUndefined()
    expect(ext.headers).toHaveLength(1)
    expect(ext.headers[0]!.name).toBe(GATE_HEADER)
    expect(ext.headers[0]!.provider.value({})).toBeUndefined()
    const log = ctx.get('sessionLogDeepSeek') as FakeLog
    expect(log.exclusions).toHaveLength(1)
    expect(log.exclusions[0]!()).toBe(false)

    await extFiber.dispose()
    await settle()
    expect(gate.armed()).toBe(false)
  })

  it('stays unarmed when sessionLogDeepSeek exists but registerExclusion throws', async () => {
    const ctx = track(new Context())
    await ctx.plugin(FakeExt, {})
    await ctx.plugin(FakeLog, { fail: true })
    const rec = noteRecorder()
    const gate = new MessagesGate({ noteDiff: rec.noteDiff })
    gate.arm(ctx, handlers())
    await settle()
    expect(gate.armed()).toBe(false)
    expect(rec.notes.some(n => n[0] === 'host_api_changed')).toBe(true)
  })

  it('broken(why) disarms once and notes only the first break', async () => {
    const ctx = track(new Context())
    await ctx.plugin(FakeExt, {})
    const rec = noteRecorder()
    let changes = 0
    const gate = new MessagesGate({ noteDiff: rec.noteDiff, onChange: () => { changes++ } })
    gate.arm(ctx, handlers())
    await settle()
    expect(gate.armed()).toBe(true)
    const before = changes
    gate.broken('x')
    gate.broken('y')
    expect(gate.armed()).toBe(false)
    expect(changes).toBe(before + 1)
    expect(rec.notes.filter(n => n[0] === 'host_api_changed')).toHaveLength(1)
  })
})

describe('K1 createAccountLine', () => {
  it('balance refuses OFFICIAL_OFF without calling getBalance when the switch is off', async () => {
    const h = accountHost({ enabled: false })
    await settle()
    await expect(h.line.balance(new AbortController().signal)).rejects.toThrow('OFFICIAL_OFF')
    expect(h.account.balanceCalls).toHaveLength(0)
  })

  it('balance calls deepseekAccount.getBalance with the DSH meta and meters the result', async () => {
    const h = accountHost()
    h.account.getBalanceImpl = async () => ({ status: 'ready', value: [{ currency: 'CNY', balance: '12.5' }], bonusWallets: [] })
    await settle()
    const meter = await h.line.balance(new AbortController().signal)
    expect(meter).toEqual({ eligible: true, balanceCny: 12.5 })
    expect(h.account.balanceCalls).toEqual([{
      version: APP_IDENTITY.version, locale: 'zh-CN', timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    }])
  })

  it('balance refuses ACCOUNT_SERVICE_MISSING when no account service is present', async () => {
    const ctx = track(new Context())
    new FakeLlm(ctx, {})
    const gate: MessagesGateLike = { arm() {}, armed: () => true, broken() {} }
    const line = createAccountLine(ctx, { gate, enabled: () => true })
    await expect(line.balance(new AbortController().signal)).rejects.toThrow('ACCOUNT_SERVICE_MISSING')
  })

  it('ready follows watchState from credential-stored to signed-out and notifies onChange', async () => {
    const h = accountHost()
    await settle()
    expect(h.line.ready()).toBe(false)
    h.account.feed.push({ state: { status: 'credential-stored' } })
    await settle()
    expect(h.line.ready()).toBe(true)
    const afterSignIn = h.changes()
    expect(afterSignIn).toBeGreaterThanOrEqual(1)
    // 0.3.5 F7: every 「signed in」 DSH sends is a fresh chance for the lines (DSH coalesces sign-out + sign-in into one),
    // so a repeated credential-stored notifies again (it never turns the official switch on; see gate-undo.spec).
    h.account.feed.push({ state: { status: 'credential-stored' } })
    await settle()
    expect(h.line.ready()).toBe(true)
    expect(h.changes()).toBe(afterSignIn + 1)
    h.account.feed.push({ state: { status: 'signed-out' } })
    await settle()
    expect(h.line.ready()).toBe(false)
    expect(h.changes()).toBe(afterSignIn + 2)
  })

  it('ready is false when the adapter is missing or the gate is not armed', async () => {
    const noAdapter = accountHost({ adapter: false, gateArmed: true })
    await settle()
    noAdapter.account.feed.push({ state: { status: 'credential-stored' } })
    await settle()
    expect(noAdapter.line.ready()).toBe(false)

    const noGate = accountHost({ adapter: true, gateArmed: false })
    await settle()
    noGate.account.feed.push({ state: { status: 'credential-stored' } })
    await settle()
    expect(noGate.line.ready()).toBe(false)
    noGate.setGateArmed(true)
    expect(noGate.line.ready()).toBe(true)
  })

  it('follows llm/adapters-updated when the account adapter appears or disappears', async () => {
    const h = accountHost({ adapter: false })
    await settle()
    h.account.feed.push({ state: { status: 'credential-stored' } })
    await settle()
    expect(h.line.ready()).toBe(false)
    const emit = h.ctx as unknown as { emit: (name: string) => void }
    h.llm.providers = [{ id: ACCOUNT_PROVIDER }]
    emit.emit('llm/adapters-updated')
    expect(h.line.ready()).toBe(true)
    h.llm.providers = []
    emit.emit('llm/adapters-updated')
    expect(h.line.ready()).toBe(false)
  })

  it('balance rejects with the abort reason when getBalance hangs and the signal aborts', async () => {
    const h = accountHost()
    let release: ((value: unknown) => void) | undefined
    h.account.getBalanceImpl = () => new Promise(resolve => { release = resolve })
    await settle()
    const controller = new AbortController()
    const reason = new Error('TEST_ONLY stopped')
    const pending = h.line.balance(controller.signal)
    expect(h.account.balanceCalls).toHaveLength(1)
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)
    release?.({ status: 'ready', value: [{ currency: 'CNY', balance: '9' }], bonusWallets: [] })
    await settle()
  })

  it('balance refuses an already aborted signal before calling getBalance', async () => {
    const h = accountHost()
    await settle()
    const controller = new AbortController()
    const reason = new Error('TEST_ONLY already stopped')
    controller.abort(reason)
    await expect(h.line.balance(controller.signal)).rejects.toBe(reason)
    expect(h.account.balanceCalls).toHaveLength(0)
  })
})
