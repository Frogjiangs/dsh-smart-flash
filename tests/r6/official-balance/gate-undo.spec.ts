/** 0.3.5 · R5：MessagesGate 卸载时主动摘掉挂在 DSH 上的三个钩子（扩展字段、请求头、会话日志排除）。 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { MessagesGate } from '../../../subscription/account-line.ts'

const contexts: Context[] = []
const track = (ctx: Context): Context => { contexts.push(ctx); return ctx }
const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setTimeout(resolve, 0))
}
const handlers = { prepare: () => undefined, header: () => undefined, excludeLog: () => false } as never

afterEach(async () => {
  for (const ctx of contexts.splice(0)) { try { await ctx.fiber.dispose() } catch { /* TEST_ONLY */ } }
})

class StubExt extends Service { static undo = { field: 0, header: 0 }
  constructor(ctx: Context) { super(ctx, 'deepseekLlmApiExtensions') }
  register() { return () => { StubExt.undo.field++ } }
  registerHeader() { return async () => { StubExt.undo.header++ } } }
class StubLog extends Service { static undo = 0
  constructor(ctx: Context) { super(ctx, 'sessionLogDeepSeek') }
  registerExclusion() { return () => { StubLog.undo++ } } }

class NoUndoExt extends Service {
  constructor(ctx: Context) { super(ctx, 'deepseekLlmApiExtensions') }
  register() { return undefined }
  registerHeader() { return undefined }
}
class NoUndoLog extends Service {
  constructor(ctx: Context) { super(ctx, 'sessionLogDeepSeek') }
  registerExclusion() { return undefined }
}

/** 第一个撤销（请求头）同步抛错：它后面的扩展字段撤销和另一处日志排除撤销都要照常调到。 */
class ThrowHeaderExt extends Service { static undo = { field: 0, header: 0 }
  constructor(ctx: Context) { super(ctx, 'deepseekLlmApiExtensions') }
  register() { return () => { ThrowHeaderExt.undo.field++ } }
  registerHeader() { return () => { ThrowHeaderExt.undo.header++; throw new Error('TEST_ONLY undo header') } } }

/** 请求头的撤销返回一个拒绝的 Promise：卸载不抛错，其他撤销照常调。 */
class RejectHeaderExt extends Service { static undo = { field: 0, header: 0 }
  constructor(ctx: Context) { super(ctx, 'deepseekLlmApiExtensions') }
  register() { return () => { RejectHeaderExt.undo.field++ } }
  registerHeader() { return async () => { RejectHeaderExt.undo.header++; throw new Error('TEST_ONLY undo header async') } } }

const armGate = async (root: Context, Ext: new (ctx: Context) => Service, Log: new (ctx: Context) => Service) => {
  await root.plugin(Ext as never)
  await root.plugin(Log as never)
  const gate = new MessagesGate()
  const fiber = root.plugin({ name: 'TEST_ONLY flash', apply: (c: Context) => gate.arm(c, handlers) })
  await fiber
  await settle()
  return { gate, fiber }
}

describe('MessagesGate 卸载时撤销挂在宿主上的钩子（R5）', () => {
  it('卸载时扩展字段、请求头、日志排除三个撤销函数各调一次，armed() 变 false', async () => {
    StubExt.undo = { field: 0, header: 0 }
    StubLog.undo = 0
    const root = track(new Context())
    const { gate, fiber } = await armGate(root, StubExt, StubLog)
    expect(gate.armed()).toBe(true)
    await fiber.dispose()
    await settle()
    expect(StubExt.undo).toEqual({ field: 1, header: 1 })
    expect(StubLog.undo).toBe(1)
    expect(gate.armed()).toBe(false)
  })

  it('宿主不给撤销函数（三个注册方法都返回 undefined）：卸载不抛错，armed() 变 false', async () => {
    const root = track(new Context())
    const { gate, fiber } = await armGate(root, NoUndoExt, NoUndoLog)
    expect(gate.armed()).toBe(true)
    let threw: unknown
    try { await fiber.dispose() } catch (error) { threw = error }
    await settle()
    expect(threw).toBeUndefined()
    expect(gate.armed()).toBe(false)
  })

  it('撤销函数自己抛错：卸载不抛错，另外两个撤销函数照样被调', async () => {
    ThrowHeaderExt.undo = { field: 0, header: 0 }
    StubLog.undo = 0
    const root = track(new Context())
    const { gate, fiber } = await armGate(root, ThrowHeaderExt, StubLog)
    expect(gate.armed()).toBe(true)
    let threw: unknown
    try { await fiber.dispose() } catch (error) { threw = error }
    await settle()
    expect(threw).toBeUndefined()
    expect(ThrowHeaderExt.undo).toEqual({ field: 1, header: 1 })
    expect(StubLog.undo).toBe(1)
    expect(gate.armed()).toBe(false)
  })

  it('撤销函数返回拒绝的 Promise：卸载不抛错，另外两个撤销函数照样被调', async () => {
    RejectHeaderExt.undo = { field: 0, header: 0 }
    StubLog.undo = 0
    const root = track(new Context())
    const { gate, fiber } = await armGate(root, RejectHeaderExt, StubLog)
    expect(gate.armed()).toBe(true)
    let threw: unknown
    try { await fiber.dispose() } catch (error) { threw = error }
    await settle()
    expect(threw).toBeUndefined()
    expect(RejectHeaderExt.undo).toEqual({ field: 1, header: 1 })
    expect(StubLog.undo).toBe(1)
    expect(gate.armed()).toBe(false)
  })
})
