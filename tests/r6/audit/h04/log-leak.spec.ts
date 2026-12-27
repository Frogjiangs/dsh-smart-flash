/**
 * H04 · Smart Flash 控制台日志出口（攻击者视角，可重跑）。
 * 路由器归还租约时抛出的异常原文进入 ctx.logger.warn；在异常里放请求头、密钥、DSH_HOME 路径、Windows 用户名、
 * 额度组名金丝雀，看日志里出现了什么。断言写的是应有结果：红 = 漏出。
 * 全部离线：线上的两个订阅地址由 F02 夹具在内存里应答，不联网、不读真实凭证。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeRouter, adapterHost, text, type AcquireCall } from '../../history/fixture.ts'
import { prompt, system } from '../../history/messages.ts'
import type { LiveLease } from '../../../../subscription/contracts.ts'

const C = {
  header: 'sk-ant-' + 'HDRCANARY00000000000001',
  winUser: 'canarywinuser',
  dshHome: 'C:\\Users\\canarywinuser\\.dsh-canary-home',
  quotaGroup: 'quota-grp-canary',
  endpoint: 'canary-home-go',
  envName: 'DSH_CANARY_ENV_SECRET',
}

/** 每个租约的 finish 都抛出带金丝雀的异常，像 SQLite 或网络层的原始报错那样。 */
class ThrowingRouter extends FakeRouter {
  override async acquire(sessionId: string, signal: AbortSignal, required?: string, purpose?: string): Promise<LiveLease> {
    const lease = await (purpose === undefined
      ? required === undefined ? super.acquire(sessionId, signal) : super.acquire(sessionId, signal, required)
      : super.acquire(sessionId, signal, required, purpose))
    return {
      ...lease,
      endpointId: C.endpoint,
      finish: () => {
        throw Error(`SQLITE_IOERR: disk I/O error at ${C.dshHome}\\state\\smart-flash-subscriptions\\endpoints.sqlite `
          + `(group ${C.quotaGroup}); upstream said: authorization: Bearer ${C.header}; ${C.envName}=${C.header}`)
      },
    }
  }
}

const captured: string[] = []
afterEach(() => { vi.restoreAllMocks(); captured.length = 0 })

function capture(logger: unknown) {
  // 同时截获 cordis 记录器（原型上的 warn/info/error/debug）与 console/stdio，哪条路写出都能看到。
  const proto = logger && typeof logger === 'object' ? Object.getPrototypeOf(logger) as Record<string, unknown> : undefined
  for (const level of ['warn', 'info', 'error', 'debug', 'success'] as const) {
    if (proto && typeof proto[level] === 'function') {
      vi.spyOn(proto as Record<string, (...args: unknown[]) => unknown>, level).mockImplementation((...args: unknown[]) => { captured.push(args.map(String).join(' ')) })
    }
    if (logger && typeof (logger as Record<string, unknown>)[level] === 'function' && Object.hasOwn(logger as object, level)) {
      vi.spyOn(logger as Record<string, (...args: unknown[]) => unknown>, level).mockImplementation((...args: unknown[]) => { captured.push(args.map(String).join(' ')) })
    }
  }
  for (const level of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { captured.push(args.map(String).join(' ')) })
  }
}

describe('H04 · Flash 日志不带出路由器异常原文', () => {
  it('归还租约失败时，日志里没有请求头、密钥、本机路径、用户名、额度组名和环境变量名', async () => {
    const host = await adapterHost(c => text(c.body.model, 'ok'), new ThrowingRouter(FakeRouter.honoring('go')) as FakeRouter)
    try {
      capture((host.ctx as unknown as { logger?: unknown }).logger)
      await host.run({ messages: [system('S'), prompt('P')] })
      // cordis 的 LoggerService 把每条消息留在 buffer 里（随后交给各 exporter，即 DSH 日志）。
      const buffer = (host.ctx as unknown as { logger: { buffer: { type: string; args: unknown[] }[] } }).logger.buffer
      for (const m of buffer) captured.push(m.type + ' ' + m.args.map(a => a instanceof Error ? a.message + ' ' + a.stack : String(a)).join(' '))
    } finally {
      await host.close()
    }
    const log = captured.join('\n')
    expect(log.length, '应至少有一条日志（否则截获失败，本用例无效）').toBeGreaterThan(0)
    const leaked = (Object.keys(C) as (keyof typeof C)[]).filter(k => log.includes(C[k]))
    expect(leaked).toEqual([])
  })
})

export type { AcquireCall }
