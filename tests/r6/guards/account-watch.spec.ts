/** DSH 的账号状态断了（凭据一时读不出来）：当成没登录，官方账号线先不用；隔 1 秒、2 秒、4 秒地重连，不空转（空转会把
 * DSH 卡死）；一连上就恢复；卸载以后不再连。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { createAccountLine } from '../../../subscription/account-line.ts'

type Watch = (signal: AbortSignal) => AsyncIterable<unknown>
class Account extends Service {
  static calls = 0
  static next: Watch
  constructor(ctx: Context) { super(ctx, 'deepseekAccount') }
  watchState(signal: AbortSignal) {
    // 真空转起来会一直占着、测不完，这里到 50 次就停住，让题红而不是卡死。
    if (++Account.calls > 50) return (async function* () { await new Promise(() => {}) })()
    return Account.next(signal)
  }
}
const stored = { type: 'snapshot', state: { status: 'credential-stored' } }
const broken: Watch = async function* () { throw Error('keyring unavailable') }
const until = (signal: AbortSignal) => new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }))

beforeEach(() => { vi.useFakeTimers(); Account.calls = 0 })
afterEach(() => { vi.useRealTimers() })

async function setup() {
  const ctx = new Context()
  ctx.provide('llm' as never, { listProviders: () => [{ id: 'deepseek-account' }] } as never)
  const onChange = vi.fn()
  const account = createAccountLine(ctx, { gate: { arm() {}, armed: () => true, broken() {} }, enabled: () => true, onChange })
  const service = ctx.plugin(Account as never) as unknown as { dispose(): Promise<void> }
  await vi.advanceTimersByTimeAsync(0)
  return { ctx, account, onChange, service }
}

it('一直读不出来：1 秒、2 秒、4 秒地隔开重连，最多隔一分钟', async () => {
  Account.next = broken
  const { ctx } = await setup()
  const seen = [Account.calls]
  for (const wait of [999, 1, 1_999, 1, 3_999, 1]) { await vi.advanceTimersByTimeAsync(wait); seen.push(Account.calls) }
  expect(seen).toEqual([1, 1, 2, 2, 3, 3, 4])
  await vi.advanceTimersByTimeAsync(10 * 60_000)
  const before = Account.calls
  await vi.advanceTimersByTimeAsync(10 * 60_000)
  expect(Account.calls - before).toBe(10)
  await ctx.fiber.dispose()
})

it('登录着的时候断了：马上当成没登录，并通知线路；重连上就恢复', async () => {
  let cut!: () => void
  Account.next = async function* () { yield stored; await new Promise<void>(done => { cut = done }); throw Error('keyring unavailable') }
  const { ctx, account, onChange } = await setup()
  expect(account.ready()).toBe(true)
  onChange.mockClear()
  Account.next = async function* (signal) { yield stored; await until(signal) }
  cut()
  await vi.advanceTimersByTimeAsync(0)
  expect(account.ready()).toBe(false)
  expect(onChange).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(account.ready()).toBe(true)
  expect(onChange).toHaveBeenCalledTimes(2)
  await ctx.fiber.dispose()
})

it('账号服务撤掉以后：当成没登录，不再连，也不留定时器', async () => {
  Account.next = broken
  const { ctx, account, service } = await setup()
  await service.dispose()
  await vi.advanceTimersByTimeAsync(5 * 60_000)
  expect(Account.calls).toBe(1)
  expect(account.ready()).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
  await ctx.fiber.dispose()
})
