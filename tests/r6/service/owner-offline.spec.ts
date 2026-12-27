/** 真入口，默认时限。断网用本机服务。 */
import { afterEach, expect, it, vi } from 'vitest'
import { WAIT } from '../../../subscription/lines.ts'
import { answer, rig, type Upstream } from './not-sent-rig.ts'

let open: { close(): Promise<void> } | undefined
afterEach(async () => { await open?.close(); open = undefined; vi.restoreAllMocks() })

async function fixture(up: Upstream | Partial<Record<'go' | 'ollama', Upstream>>, two = false) {
  const normal = WAIT.unattendedMs
  const t = open = await rig(up, { lines: two ? ['go', 'ollama'] : ['go'] })
  WAIT.unattendedMs = normal
  return t
}

it.each([false, true])('断线第八秒恢复并刷新，等待中的当场发，已经停止的不发（停止 %s）', async stop => {
  const t = await fixture(answer.reset)
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
  const p = t.ask()
  await t.pass(8_000)
  expect(t.calls).toEqual(['go', 'go', 'go'])
  if (stop) { p.stop(); await t.pass(100) }
  t.set(answer.ok)
  await t.drive(t.rpc('me', { kind: 'refresh' }))
  await t.pass(500)
  expect(t.calls.length).toBe(stop ? 3 : 4)
  if (!stop) expect((await p.done()).end?.kind).toBe('completed')
  await t.pass(15_000)
  expect(t.calls.length).toBe(stop ? 3 : 4)
})

it.each([false, true])('用量能查到，模型连接后一直没出字，等足首字时限只试别家（有备用 %s）', async two => {
  const t = await fixture({ go: answer.silent, ollama: answer.ok }, two)
  const p = t.ask()
  await t.pass(44_000)
  expect(t.calls).toEqual(['go'])
  await t.pass(10_000)
  expect(t.calls).toEqual(two ? ['go', 'ollama'] : ['go'])
  const r = await p.done()
  if (two) expect(r.end?.kind).toBe('completed')
  else expect(r.end).toMatchObject({ kind: 'error', error: { message: '这条线路连接后 45 秒没有开始回答，已经断开。请稍后再发。' } })
})
