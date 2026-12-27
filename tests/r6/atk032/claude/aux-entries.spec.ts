/** atk032 · Claude 席 · 辅助请求只走订阅：找漏网入口。
 * 已查 DSH 0.3.0-rc.2 源码里全部调用模型的地方：起标题 session-title、压缩 compaction、自动审阅 auto-review、时间线 timeline-report
 * 都带 purpose，只有正文（dsh-agent-loop）不带。DS 席用的是「自动」选路；这里打固定官方的会话、它的子会话、没人覆盖的 timeline-report。 */
import { afterEach, describe, expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { closeOpenHosts, makeAccountHost, messagesText, type AccountHost } from './harness.ts'

afterEach(closeOpenHosts)
const PURPOSES = ['session-title', 'compaction', 'auto-review', 'timeline-report', 'some-future-plugin', ''] as const
const reason = (r: Awaited<ReturnType<AccountHost['send']>>) => (r.last as never as { reason?: { kind: string; failure?: { code?: string } } })?.reason

async function pinned(onlyOfficial: boolean, messagesReply?: Parameters<typeof makeAccountHost>[0] extends infer O ? O extends { messagesReply?: infer M } ? M : never : never) {
  const h = await makeAccountHost(messagesReply === undefined ? {} : { messagesReply })
  await h.waitAccount()
  await h.enableOfficial(onlyOfficial)
  await h.waitOfficialReady()
  await h.invoke({ kind: 'pick', value: 'deepseek-api' })
  return h
}

describe('会话固定走官方时', () => {
  it.each([[false, '订阅有空位'], [true, '订阅全关']] as const)('辅助请求一律 0 官方（onlyOfficial=%s，%s）；正文照走官方', async (onlyOfficial) => {
    const h = await pinned(onlyOfficial)
    const ends: Record<string, unknown> = {}
    for (const purpose of PURPOSES) { const r = await h.send({ purpose, timeoutMs: 500 }); ends[purpose] = reason(r)?.failure?.code ?? reason(r)?.kind ?? String(r.error) }
    console.log('[claude][aux-pinned]', JSON.stringify({ onlyOfficial, ends, messages: h.counters.messages, prepare: h.double.prepareCalls, sub: h.host.requests.length }))
    expect(h.counters.messages).toBe(0)
    expect(h.double.prepareCalls).toBe(0)
    await h.send()
    expect(h.counters.messages).toBe(1)
  })

  it('官方答到一半断开 → 起标题成功 → DSH 重做正文：仍不许第二次走官方', async () => {
    const half = () => {
      const body = ['message_start', 'content_block_start', 'content_block_delta'].map((type, i) => `event: ${type}\ndata: ${JSON.stringify([
        { type, message: { id: 'm', type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
        { type, index: 0, content_block: { type: 'text', text: '' } }, { type, index: 0, delta: { type: 'text_delta', text: 'HALF' } }][i])}\n\n`).join('')
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const h = await pinned(false, (_c, i) => i === 0 ? half() : messagesText('SECOND-PAID'))
    const messages = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'TEST_ONLY same step' }] })]
    const first = await h.send({ messages })
    const title = await h.send({ purpose: 'session-title' })
    const redo = await h.send({ messages })
    console.log('[claude][aux-between-redo]', JSON.stringify({ first: reason(first)?.failure?.code, title: reason(title)?.kind, redo: reason(redo)?.kind, messages: h.counters.messages }))
    expect(reason(title)?.kind).toBe('stop')
    expect(h.counters.messages).toBe(1)
  })
})
