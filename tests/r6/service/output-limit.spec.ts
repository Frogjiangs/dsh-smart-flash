import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import * as Flash from '../../../subscription/index.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { hostFixture, GO_MODEL, OLLAMA_MODEL, textReply, type WireCall } from './host-fixture.ts'

const OLLAMA_WIRE = 'https://ollama.com/v1/chat/completions'

/**
 * 现成离线 fixture 的 Ollama 订阅端点，改为 1M 长窗口、393216 输出能力。
 * 显式声明该 OpenAI 兼容端点读取 max_tokens，便于直接核对传输体上的字面字段；
 * 同时断言不再出现 max_completion_tokens，避免出现第二份输出上限。
 */
const MILLION_OLLAMA = {
  'ollama-cloud': {
    apiKeyEnv: 'A10_FIXTURE_OLLAMA',
    api: 'openai-completions',
    baseURL: 'https://ollama.com/v1',
    compat: { maxTokensField: 'max_tokens' },
    models: [{ id: OLLAMA_MODEL, contextWindow: 1_000_000, maxTokens: 393_216 }],
  } as never,
}

const open: Array<{ close(): Promise<unknown> }> = []
afterEach(async () => { await Promise.all(open.splice(0).map(host => host.close())) })

type Host = Awaited<ReturnType<typeof hostFixture>>

async function boot(sessionId: string): Promise<Host> {
  const host = await hostFixture(call => textReply(call.body.model, 'ok'), { providers: MILLION_OLLAMA })
  open.push(host)
  await host.ctx.plugin(Flash)
  await host.create(sessionId)
  host.ctx.get('smartFlashSubscriptions')!.pick(sessionId, 'ollama')
  return host
}

async function sendWithMaxTokens(host: Host, sessionId: string, maxTokens?: number): Promise<StreamChunk[]> {
  const call = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens })
  const chunks: StreamChunk[] = []
  for await (const chunk of call.stream({
    ...call.config,
    sessionId: SessionId(sessionId),
    messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'output limit fixture' }] })],
  })) chunks.push(chunk)
  return chunks
}

function wireBody(call: WireCall): Record<string, unknown> {
  return call.body
}

describe('Flash 1214 · 百万上下文的订阅输出', () => {
  it.each([
    [undefined, 393_216],
    [393_216, 393_216],
    [1_234, 1_234],
  ] as const)('maxTokens=%s 只产生一个发送，实际输出上限为 %i', async (limit, expected) => {
    const id = 'output-limit-' + (limit ?? 'default')
    const host = await boot(id)
    const chunks = await sendWithMaxTokens(host, id, limit)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(host.requests).toHaveLength(1)
    expect(host.fetched.filter(entry => entry.startsWith('POST '))).toEqual([`POST ${OLLAMA_WIRE}`])
    expect(host.prepared).toHaveLength(1)
    const body = wireBody(host.requests[0]!)
    expect(body.model).toBe(OLLAMA_MODEL)
    expect(body.max_tokens).toBe(expected)
    expect(body.max_completion_tokens).toBeUndefined()
  })

  it.each([
    [undefined, 384_000],
    [384_000, 384_000],
    [320_000, 320_000],
  ] as const)('Go 线路声明 %s 时，保留逻辑窗口，实际发送上限为 %i', async (lineCap, expected) => {
    const id = 'output-limit-go-' + (lineCap ?? 'catalog')
    const host = await hostFixture(call => textReply(call.body.model), { providers: {
      ...MILLION_OLLAMA,
      'opencode-go': { apiKeyEnv: 'A10_FIXTURE_GO', models: [{
        id: GO_MODEL, contextWindow: 1_000_000, ...(lineCap === undefined ? {} : { maxTokens: lineCap }),
      }] } as never,
    } })
    open.push(host)
    await host.ctx.plugin(Flash)
    await host.create(id)
    host.ctx.get('smartFlashSubscriptions')!.pick(id, 'go')
    const chunks = await sendWithMaxTokens(host, id)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(host.requests).toHaveLength(1)
    expect(host.requests[0]!.body.model).toBe(GO_MODEL)
    expect(wireBody(host.requests[0]!).max_tokens).toBe(expected)
    expect(host.logical.at(-1)?.maxTokens).toBe(393_216)
  })

  it.each([393_217, 500_000])('超限值 %i 在发送前拒绝，不触发其他线路', async limit => {
    const id = 'output-limit-rejected-' + limit
    const host = await boot(id)
    const chunks = await sendWithMaxTokens(host, id, limit)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(host.prepared).toEqual([])
    expect(host.requests).toEqual([])
    expect(host.fetched.filter(entry => entry.startsWith('POST '))).toEqual([])
  })
})
