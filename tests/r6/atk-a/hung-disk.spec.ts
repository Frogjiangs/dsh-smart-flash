/** atk-a · 轴3：日志盘卡死（appendFile / mkdir 永不返回，像网络盘断开、杀毒锁住）时，请求照常、卸载 ≤2.5 秒、
 * 不留 run-log 定时器。只卡 logs/ 下的文件，其他状态文件正常。 */
import { createHook } from 'node:async_hooks'
import { getCallSites } from 'node:util'
import { afterEach, expect, it, vi } from 'vitest'
import { stopwatch } from '../clock.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'

const stuck = { append: 0, mkdir: 0, mode: 'append' as 'append' | 'mkdir' }
vi.mock('node:fs/promises', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  const isLog = (p: unknown) => /smart-flash-subscriptions[\\/]logs/.test(String(p))
  const mod = {
    ...real,
    appendFile: ((file: unknown, ...rest: unknown[]) => {
      if (isLog(file) && stuck.mode === 'append') { stuck.append++; return new Promise(() => {}) }
      return (real.appendFile as (...a: unknown[]) => Promise<void>)(file, ...rest)
    }) as typeof real.appendFile,
    mkdir: ((dir: unknown, ...rest: unknown[]) => {
      if (isLog(dir) && stuck.mode === 'mkdir') { stuck.mkdir++; return new Promise(() => {}) }
      return (real.mkdir as (...a: unknown[]) => Promise<unknown>)(dir, ...rest)
    }) as typeof real.mkdir,
  }
  return { ...mod, default: mod }
})

const Flash = await import('../../../subscription/index.ts')
const { LIVE_MODEL, LIVE_PROVIDER } = await import('../../../subscription/contracts.ts')
const { hostFixture, textReply } = await import('../service/host-fixture.ts')

const open: Array<{ close(): Promise<unknown> }> = []
afterEach(async () => { for (const h of open.splice(0)) await h.close() })

async function send(ctx: Context, id: string) {
  const call = await ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
  const chunks: StreamChunk[] = []
  for await (const chunk of call.stream({ ...call.config, sessionId: SessionId(id), messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) chunks.push(chunk)
  return chunks.at(-1)
}

for (const mode of ['append', 'mkdir'] as const) {
  it(`日志盘 ${mode} 卡死：请求照常完成、卸载 ≤2.5 秒、不留 run-log 定时器`, async () => {
    stuck.mode = mode
    const live = new Map<number, { _destroyed?: boolean }>()
    const hook = createHook({
      init(id, type, _t, resource) {
        if (type !== 'Timeout') return
        if (getCallSites(32).some(f => (f.scriptName ?? '').replace(/\\/g, '/').includes('/subscription/run-log.ts'))) live.set(id, resource as { _destroyed?: boolean })
      },
      destroy(id) { live.delete(id) },
    }).enable()
    try {
      const host = await hostFixture(call => textReply(call.body.model, 'ok'))
      open.push(host)
      const fork = await host.ctx.plugin(Flash)
      const sid = `atk-a-hung-${mode}`
      await host.create(sid)
      const t0 = performance.now()
      for (let i = 0; i < 3; i++) expect(await send(host.ctx, sid)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      await new Promise(r => setTimeout(r, 2_600)) // one flush attempt gets stuck
      for (let i = 0; i < 2; i++) expect(await send(host.ctx, sid)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      const sendMs = performance.now() - t0 - 2_600
      const took = stopwatch()
      await fork.dispose()
      const unloadMs = took()
      await new Promise(r => setImmediate(r))
      console.log(`[atk-a] hung ${mode}: stuck=${JSON.stringify(stuck)} sendMs=${Math.round(sendMs)} unloadMs=${Math.round(unloadMs)} leftTimers=${[...live.values()].filter(t => !t._destroyed).length}`)
      expect(stuck[mode]).toBeGreaterThan(0)
      expect(unloadMs).toBeLessThan(2_500)
      expect([...live.values()].filter(t => !t._destroyed)).toEqual([])
    } finally { hook.disable() }
  }, 30_000)
}
