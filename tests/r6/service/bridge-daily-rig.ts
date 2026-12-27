/** T3 每天走的路：真的桥接器（harness-bridge/src）加真的插件入口，上游和额度接口是本地假的。
 * 只看 T3 看得到的（任务状态、错误码、那句等待的话、线路视图）和假上游真的收到的请求。
 * 桥接器不跟着这个插件一起换：这里红了，就是换插件会让日用的桥接器变样。 */
import { appendFileSync } from 'node:fs'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { WAIT } from '../../../subscription/lines.ts'
import { bootJoint, directCall, textReply, type JointBootOpts, type ReplyFn, type WireRecord } from '../audit/a21-pay/helpers.ts'

const SAVED = { ...WAIT }
const FAKE_CLOCK = { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] as ('setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval' | 'Date' | 'performance')[] }
const realSetTimeout = globalThis.setTimeout
const ioYield = (ms = 2) => new Promise<void>(r => { realSetTimeout(r, ms) })
beforeEach(() => { WAIT.attendedMs = 3_000 })
afterEach(() => { vi.useRealTimers(); Object.assign(WAIT, SAVED) })

let n = 0
export const GO2 = 'Bearer a21-offline-go-2'
export const ok = (c: Parameters<ReplyFn>[1]) => textReply(c.body.model, 'offline answer')
export const refuse = (status: number, message: string, headers: Record<string, string> = {}) =>
  Response.json({ error: { message } }, { status, headers })
type Env = Awaited<ReturnType<typeof bootJoint>>

export async function driveFake<T>(work: Promise<T>, maxMs = 30_000, stepMs = 200): Promise<T> {
  if (!vi.isFakeTimers()) return await work
  let done = false
  const p = work.finally(() => { done = true })
  await ioYield(5)
  let advanced = 0
  while (!done && advanced < maxMs) {
    await vi.advanceTimersByTimeAsync(stepMs)
    advanced += stepMs
    await ioYield(2)
  }
  return await p
}

export async function pollFake<T>(check: () => T | Promise<T>, want: T, timeoutMs = 8_000): Promise<void> {
  if (!vi.isFakeTimers()) { await expect.poll(check, { timeout: timeoutMs }).toBe(want); return }
  let got = await check()
  let tries = 0
  while (got !== want && tries < timeoutMs / 5) {
    await ioYield(5)
    tries++
    got = await check()
  }
  expect(got).toBe(want)
}

export async function day(name: string, reply: ReplyFn, opts: JointBootOpts & { fakeClock?: boolean }, run: (e: Env & {
  sid: string; job(id: string): Promise<Record<string, any>>; end(id: string): Promise<Record<string, any>>
  route(pick?: string): Promise<Record<string, any>>; note(k: string, v: unknown): void; t3(): WireRecord[]; busy(): Promise<number>
  /** The user's own conversation, on this line for as long as its reply takes. */
  own(tag: string, pick: string): { stop(): void; done: Promise<unknown> }
}) => Promise<void>): Promise<void> {
  const { fakeClock, ...bootOpts } = opts
  if (fakeClock) vi.useFakeTimers(FAKE_CLOCK)
  const sid = `bd-${name}-${++n}`
  const e = await bootJoint(sid, reply, { optInPayg: false, ...bootOpts })
  const job = (id: string) => e.client.handle({ kind: 'status', id, trace: true }) as Promise<Record<string, any>>
  const route = (pick?: string) => e.client.handle({ kind: 'route', ...pick ? { pick } : {} } as never) as Promise<Record<string, any>>
  const note = (k: string, v: unknown) => {
    if (process.env.BRIDGE_RECORD) appendFileSync(process.env.BRIDGE_RECORD, JSON.stringify({ name, k, v }) + '\n')
  }
  try {
    await run({ ...e,
      sid, job, route, note,
      async end(id: string) {
        const { done, pending } = await driveFake(e.waitAll([id], 25_000), 30_000)
        expect(pending).toEqual([])
        const j = done.get(id)!
        note('end', { state: j.state, error: j.error, message: j.message, sends: e.wire.map(w => `${w.tag}@${w.route}`) })
        return j
      },
      t3: () => e.wire.filter(w => w.isT3Main || w.isT3Work),
      busy: async () => ((await route()).accounts as { inFlight: number }[]).reduce((s, a) => s + a.inFlight, 0),
      own(tag: string, pick: string) {
        const ac = new AbortController(), id = `${sid}-own-${tag}`
        const done = (async () => { await e.host.create(id); e.svc().pick(id, pick, 'user'); return directCall(e.host, id, `OWN:${tag}`, { signal: ac.signal }) })()
        return { stop: () => ac.abort(), done }
      },
    } as never)
  } finally { vi.useRealTimers(); await e.close() }
}
export const paid = (e: Env) => e.wire.filter(w => w.billing !== 'subscription').length
