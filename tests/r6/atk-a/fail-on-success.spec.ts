/** atk-a · 非阻断复现：step.ts 在每次成功结束时也调 onFailure(id, undefined) 来清掉旧报错，run-log 把它当成
 * 「整步报错给用户」记成 k:'fail'，log-summary 于是把成功次数算成「报错给用户」。 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as Flash from '../../../subscription/index.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { LOG_DIR } from '../../../subscription/run-log.ts'
// @ts-expect-error plain .mjs script without types
import { readRows, summarize, render } from '../../../scripts/log-summary.mjs'
import { hostFixture, textReply } from '../service/host-fixture.ts'

const open: Array<{ close(): Promise<unknown> }> = []
afterEach(async () => { for (const h of open.splice(0)) await h.close() })

async function send(ctx: Context, id: string) {
  const call = await ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
  const chunks: StreamChunk[] = []
  for await (const chunk of call.stream({ ...call.config, sessionId: SessionId(id), messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) chunks.push(chunk)
  return chunks.at(-1)
}

it('三笔全部成功：日志里不该有 k:fail，汇总不该报「报错给用户」', async () => {
  const host = await hostFixture(call => textReply(call.body.model, 'ok'))
  open.push(host)
  const fork = await host.ctx.plugin(Flash)
  const sid = 'atk-a-fail-on-success'
  await host.create(sid)
  for (let i = 0; i < 3; i++) expect(await send(host.ctx, sid)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  await fork.dispose()
  const dir = join(host.home, 'state', 'smart-flash-subscriptions', LOG_DIR)
  expect(existsSync(dir)).toBe(true)
  const text = readdirSync(dir).map(n => readFileSync(join(dir, n), 'utf8')).join('')
  const rows = text.split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>)
  const s = summarize(readRows(dir, { since: -Infinity }))
  console.log('[atk-a] fail rows:', JSON.stringify(rows.filter(r => r.k === 'fail')))
  console.log('[atk-a] summary head:', render(s).split('\n')[0])
  expect(rows.filter(r => r.k === 'req' && r.res === 'ok')).toHaveLength(3)
  expect(rows.filter(r => r.k === 'fail')).toEqual([])
  expect(s.failedSteps).toBe(0)
}, 30_000)
