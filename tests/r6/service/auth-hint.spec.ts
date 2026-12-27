/**
 * 401 文案回归：唯一启用的 Go 订阅返回 401、官方关闭时，用户只看到一次「检查 API Key」指引，
 * 同时保留脱敏后的上游诊断与 401 信息；同一请求只发一笔 POST，不联网。
 * 拟放 tests/r6/service/auth-hint.spec.ts。
 */
import { Socket } from 'node:net'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import * as Flash from '../../../subscription/index.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import { hostFixture } from './host-fixture.ts'

const GO_WIRE = 'https://opencode.ai/inference/go/openai/v1/chat/completions'
const FAKE_KEY = 'TEST_ONLY_fixture_go_key_7c1e9a2b4d6f8031'
// No substring of this public marker should be part of the mock credential.
const UPSTREAM_MARKER = 'UPSTREAM_DIAGNOSTIC_MARKER'

it('唯一 Go 回 401：错误正文只出现一次检查 API Key 指引，保留脱敏上游诊断和 401，且只发一笔 POST', async () => {
  const rejected: string[] = []
  const deny = (kind: string): never => { rejected.push(kind); throw Error(`offline only: ${kind}`) }
  const sockets = vi.spyOn(Socket.prototype, 'connect').mockImplementation(() => deny('socket'))
  let host: Awaited<ReturnType<typeof hostFixture>> | undefined
  try {
    const fixture = await hostFixture(() => Response.json({
      error: {
        message: `${UPSTREAM_MARKER} rejected credential ${FAKE_KEY}`,
        type: 'authentication_error',
        code: 'invalid_api_key',
      },
    }, { status: 401 }), {
      credentials: { A10_FIXTURE_GO: FAKE_KEY },
    })
    host = fixture
    await fixture.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    const sessionId = 'auth-hint-401'
    await fixture.create(sessionId)
    const rpc = (command: LiveCommand) => fixture.ctx.typertGateway.invoke({
      peer: fixture.ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
    }) as Promise<LiveView>

    const plan = structuredClone((await rpc({ kind: 'read' })).endpointPlan)
    for (const ep of plan.endpoints) ep.enabled = ep.route === 'go'
    await rpc({ kind: 'saveEndpoints', plan })
    await rpc({ kind: 'setOfficial', on: false })
    const ready = await rpc({ kind: 'read' })
    expect(ready.endpointPlan.endpoints.filter(ep => ep.enabled).map(ep => ep.route)).toEqual(['go'])
    expect(ready.channels?.filter(ch => ch.enabled).map(ch => ch.id)).toEqual(['go'])

    const call = await fixture.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
    const chunks: StreamChunk[] = []
    for await (const chunk of call.stream({
      ...call.config,
      sessionId: SessionId(sessionId),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'TEST_ONLY_AUTH_HINT' }] }],
    })) chunks.push(chunk)
    const finish = chunks.at(-1)
    expect(finish).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    const message = finish?.type === 'finish' && finish.reason.kind === 'error' ? finish.reason.failure.message : ''

    expect(message.split('核对密钥').length - 1, message).toBe(1)
    expect(message, message).toContain(UPSTREAM_MARKER)
    expect(message, message).toContain('401')
    expect(message, message).not.toContain(FAKE_KEY)
    expect(fixture.requests).toHaveLength(1)
    expect(fixture.requests.map(call => call.url)).toEqual([GO_WIRE])
    expect(fixture.fetched.filter(entry => entry.startsWith('POST '))).toEqual([`POST ${GO_WIRE}`])
    expect(rejected).toEqual([])
    expect(sockets).not.toHaveBeenCalled()
  } finally {
    try { await host?.close() } finally { sockets.mockRestore() }
  }
}, 15000)
