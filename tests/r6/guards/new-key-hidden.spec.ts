/** 用户刚换了密钥，服务商的报错里就带着新密钥：对话里的报错和本机日志都不能出现它。遮密钥的名单存着用十分钟，换了就得马上重读。 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as Flash from '../../../subscription/index.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { hostFixture } from '../service/host-fixture.ts'

const open: Array<{ close(): Promise<unknown> }> = []
afterEach(async () => { for (const h of open.splice(0)) await h.close() })

// 故意不像密钥：没有 sk- 开头，光看样子认不出来，只能靠名单。
const OLD = 'quiet-harbor-lantern-seven', NEW = 'copper-meadow-violin-ninety'
const REF = 'A10_FIXTURE_GO'
const text = (dir: string): string => !existsSync(dir) ? '' : readdirSync(dir).map(n => join(dir, n)).map(p => statSync(p).isDirectory() ? text(p) : readFileSync(p, 'latin1')).join('\n')

it('换密钥之后的第一条报错就不带新密钥', async () => {
  let leak = OLD
  const host = await hostFixture(() => Response.json({ error: { message: `rejected credential <${leak}> for this request` } }, { status: 400 }), { credentials: { [REF]: OLD } })
  open.push(host)
  await host.ctx.plugin(Flash)
  await host.create('guard-key-0001')
  const fail = async () => {
    const call = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
    const chunks: StreamChunk[] = []
    for await (const c of call.stream({ ...call.config, sessionId: SessionId('guard-key-0001'), messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never)) chunks.push(c)
    return JSON.stringify(chunks.at(-1))
  }
  const first = await fail()
  expect(first, first).toContain('rejected credential')
  expect(first).not.toContain(OLD)
  host.changeCredential(REF, NEW)
  leak = NEW
  const second = await fail()
  expect(second).toContain('rejected credential')
  expect(second).not.toContain(NEW)
  await new Promise(r => setTimeout(r, 300))
  const saved = text(join(host.home, 'state', 'smart-flash-subscriptions'))
  expect(saved.length).toBeGreaterThan(0)
  for (const key of [OLD, NEW]) expect(saved).not.toContain(key)
}, 30_000)
