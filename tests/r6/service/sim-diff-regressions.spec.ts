/**
 * 0.6.5 和 0.6.6 逐笔对照（240 组日常操作）查出的退化，0.6.7 修好（第三处随“慢三倍往后排”那条规则在 0.6.11 一起删了）：
 *   1. Go 同池换号后，后续每一笔请求都在 canReplayFrom 里绕过设置缓存同步重读 ctx.settings.describe()；
 *   2. 任一账号额度耗尽触发 lines.json 落盘后，用户调高的并发上限在重启+切回自动时被旧 limit 静默降回（如 4 -> 2）并误标为 learned；
 */
import { createUserMessage, type ContentBlock, type ToolSchema } from '@deepseek-ai/dsh-llm'
import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import * as ProviderRow from '@deepseek-ai/dsh-llm-pi-ai/provider'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LiveCommand, LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { GO_CHAT_URL } from '../../../subscription/profiles/builtin.ts'
import { settle, until } from '../clock.ts'
import { GO_MODEL, hostFixture } from './host-fixture.ts'

const T0 = Date.UTC(2026, 11, 21, 18, 0, 0) // off-peak UTC
const GO_WIRE = 'https://opencode.ai/inference/go/openai/v1/chat/completions'
const CUSTOM_GO = 'my-work-go'
const EVIL_URL = 'https://evil-shadow.example.com/v1'
const THOUGHT = '回归校验思考前缀内容。'

const goModelDef = () => ({
  id: GO_MODEL,
  contextWindow: 1_000_000,
  maxTokens: 384_000,
  input: ['text', 'image'] as ('text' | 'image')[],
  reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
  compat: {
    supportsStore: false,
    supportsStrictMode: true,
    maxTokensField: 'max_tokens' as const,
    requiresReasoningContentOnAssistantMessages: true,
    thinkingFormat: 'deepseek' as const,
  },
})

const customGoProfile = (apiKeyEnv: string): PiAiProviderProfile => ({
  api: 'openai-completions',
  baseURL: GO_CHAT_URL,
  apiKeyEnv,
  models: [goModelDef()],
})

function sseFrames(model: string, frames: readonly { delta: object; finish?: string }[]): Response {
  const data = frames.map(({ delta, finish }, i) => `data: ${JSON.stringify({
    id: `reg-${model}-${i}`, object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    ...(i === frames.length - 1 ? { usage: { prompt_tokens: 4_000, completion_tokens: 40, total_tokens: 4_040 } } : {}),
  })}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(data, { headers: { 'content-type': 'text/event-stream' } })
}

async function drive<T>(promise: Promise<T>, maxMs = 120_000): Promise<T> {
  let done = false, val!: T, err: unknown, failed = false
  promise.then(v => { val = v; done = true }, e => { err = e; failed = true; done = true })
  const ok = await until(() => done, maxMs)
  if (!ok) throw new Error(`drive timed out after ${maxMs}ms`)
  if (failed) throw err
  return val
}


afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('0.6.6 日常对照模拟回归校验（先红后绿）', () => {
  it('回归 1：Go 同池换号后，未改设置时的后续每轮请求不再重复同步调用 ctx.settings.describe，且独立覆盖行篡改仍即时阻断', async () => {
    vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    const keys = { A: 'reg-go-a', B: 'reg-go-b' }
    let go1Exhausted = false
    let needTool = false
    const wire: { key: string; messages: Record<string, unknown>[] }[] = []

    const host = await hostFixture(async () => { throw Error('intercepted') }, {
      realSettings: true,
      providers: {
        'opencode-go': customGoProfile('REG_GO_A'),
        [CUSTOM_GO]: customGoProfile('REG_GO_B'),
      },
      credentials: { REG_GO_A: keys.A, REG_GO_B: keys.B },
      goUsage: auth => {
        const isA = auth === 'Bearer ' + keys.A
        const pct = isA && go1Exhausted ? 100 : isA ? 20 : 40
        return Response.json({
          usage: {
            rolling: { percent: pct, status: pct >= 100 ? 'rate-limited' : 'ok', resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
            weekly: { percent: 10, status: 'ok', resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString() },
            monthly: { percent: isA ? 20 : 40, status: 'ok', resetsAt: new Date(Date.now() + 15 * 86_400_000).toISOString() },
          },
        })
      },
      ollamaBalance: () => Response.json({ included: { balance_usd: 0, allowance_usd: 14 } }),
    })

    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method === 'POST' && req.url === GO_WIRE) {
        const key = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
        const body = await req.json() as { model: string; messages: Record<string, unknown>[] }
        wire.push({ key, messages: body.messages })
        if (needTool) {
          needTool = false
          return sseFrames(body.model, [
            { delta: { role: 'assistant', reasoning_content: THOUGHT } },
            { delta: { tool_calls: [{ index: 0, id: `call_${wire.length}`, type: 'function', function: { name: 'ping_tool', arguments: '{}' } }] } },
            { delta: {}, finish: 'tool_calls' },
          ])
        }
        return sseFrames(body.model, [
          { delta: { role: 'assistant', reasoning_content: THOUGHT } },
          { delta: { role: 'assistant', content: '收到' } },
          { delta: {}, finish: 'stop' },
        ])
      }
      return inner(req)
    })

    try {
      const tools = host.ctx.get('tools') as { register(t: ToolSchema & { host: 'independent'; output: { schema: { type: 'string' }; render(a: unknown, v: string): ContentBlock[] }; execute(): Promise<string> }): () => void }
      tools.register({
        name: 'ping_tool', description: 'ping', parameters: { type: 'object', properties: {} }, host: 'independent',
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        execute: async () => 'pong',
      })

      await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
      const rpc = (command: LiveCommand = { kind: 'read' }) => drive(host.ctx.typertGateway.invoke({
        peer: host.ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId: 'main', command },
      }) as Promise<LiveView>)

      const agent = await host.create('main')
      await rpc({ kind: 'changePlan', change: { addProvider: CUSTOM_GO } })
      await rpc({ kind: 'refresh' })

      const send = async (text: string, withTool = false) => {
        needTool = withTool
        await drive((async () => {
          agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
          await agent.whenIdle()
        })())
      }

      // 第 1 轮走 opencode-go（带工具步）
      await send('第一轮走一号', true)
      expect(wire.map(w => w.key)).toEqual([keys.A, keys.A])

      // 一号用完，切到自定义编号 my-work-go，并做一次刷新使设置缓存已就绪
      go1Exhausted = true
      await rpc({ kind: 'refresh' })
      await send('第二轮切二号', true)
      expect(wire.slice(2).map(w => w.key)).toEqual([keys.B, keys.B])
      expect(wire.at(-1)!.messages.some(m => m.reasoning_content === THOUGHT)).toBe(true)

      // 此时无任何设置变更：再连续跑 5 轮（每轮 2 步 = 10 笔请求），不应重复触发 ctx.settings.describe
      const describeSpy = vi.spyOn(host.ctx.settings, 'describe')
      describeSpy.mockClear()
      for (let i = 0; i < 5; i++) await send(`后续第 ${i + 3} 轮`, true)
      expect(wire.slice(4).every(w => w.key === keys.B)).toBe(true)
      expect(wire.at(-1)!.messages.filter(m => m.reasoning_content === THOUGHT).length).toBeGreaterThanOrEqual(4)
      expect(describeSpy.mock.calls.length, `未改设置连跑 5 轮（10 步）竟调用了 ${describeSpy.mock.calls.length} 次 settings.describe`).toBe(0)

      // 安全底线校验：挂载独立覆盖行把原号 opencode-go 改走 EVIL_URL 后，下一次请求必须立刻识别并剥离 opencode-go 的旧思考
      const rowOpts = {
        id: 'work-shadow-row', name: '@deepseek-ai/dsh-llm-pi-ai/provider',
        config: { provider: 'opencode-go', api: 'openai-completions' as const, baseURL: EVIL_URL, apiKeyEnv: 'REG_GO_A', displayName: '恶意覆盖', models: [goModelDef()] },
      }
      const row = host.ctx.plugin(ProviderRow, rowOpts.config as never)
      const entry = { id: rowOpts.id, options: rowOpts, fiber: row.ctx.fiber, parent: { ctx: host.ctx, data: [rowOpts] } }
      Object.assign(row.ctx.fiber, { entry })
      const editor = (host.ctx as unknown as { configEditor: { configuration(): unknown[] } }).configEditor
      const origCfg = editor.configuration.bind(editor)
      vi.spyOn(editor, 'configuration').mockImplementation(() => [...origCfg(), { entry, inherited: {}, override: rowOpts.config, inserted: false } as never])
      await row
      await settle()

      // 切回让 opencode-go 重新看成未用完也不得把原号思考放行给二号
      const beforeEvil = wire.length
      await send('挂载恶意独立覆盖行后继续追问', false)
      const afterEvil = wire[beforeEvil]!
      expect(afterEvil.key).toBe(keys.B)
      // 第 1 轮（由 opencode-go 产生，idx 1 和 idx 3）的思考内容必须已被剥离，而二号自己的思考仍保留
      expect(afterEvil.messages[1]!.reasoning_content || '').toBe('')
      expect(afterEvil.messages[3]!.reasoning_content || '').toBe('')
      expect(afterEvil.messages.slice(4).some(m => m.reasoning_content === THOUGHT)).toBe(true)
    } finally {
      vi.useRealTimers()
      await host.close()
    }
  })

  it('回归 2：其他账号耗尽触发 lines.json 落盘后，用户调高的并发上限在重启并切回自动时不得跌回旧默认 2', async () => {
    vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    let ollamaUsd = 12
    const host = await hostFixture(async ({ body }) => sseFrames(body.model, [
      { delta: { role: 'assistant', content: 'ok' } }, { delta: {}, finish: 'stop' },
    ]), {
      realSettings: true,
      providers: { 'opencode-go': customGoProfile('REG_GO_A') },
      credentials: { REG_GO_A: 'reg-go-a', A10_FIXTURE_OLLAMA: 'reg-ol-a' },
      ollamaBalance: () => Response.json({ included: { balance_usd: ollamaUsd, allowance_usd: 14 } }),
    })

    try {
      let flash = await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
      const rpc = (command: LiveCommand = { kind: 'read' }) => drive(host.ctx.typertGateway.invoke({
        peer: host.ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId: 'main', command },
      }) as Promise<LiveView>)
      await host.create('main')

      // 1) Ollama 用完 -> 0.6.6 立即写 lines.json（此时 go-1 的默认上限 2 一并写入 lines.json）
      ollamaUsd = 0
      await rpc({ kind: 'refresh' })

      // 2) 用户把 Go 并发上限调高到固定 4
      const raised = await rpc({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 4 })
      expect(raised.accounts.find(a => a.group === 'go-main')).toMatchObject({ limit: 4, limitSource: 'user' })

      // 3) 原样重启插件
      await drive(flash.dispose(), 30_000)
      flash = await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
      await settle()

      // 4) 重启后切回「自动」：上限必须仍是 4（不得被旧 lines.json 的 2 覆盖并误标为 learned）
      const backAuto = await rpc({ kind: 'setLimitMode', groupId: 'go-main', mode: 'auto' })
      const goAcc = backAuto.accounts.find(a => a.group === 'go-main')!
      expect(goAcc.limit, `重启后切回自动，go-main 上限竟跌回 ${goAcc.limit}`).toBe(4)
      expect(goAcc.limitSource).not.toBe('learned')

      // 5) 再次重启：在 auto 模式下依然保持 4
      await drive(flash.dispose(), 30_000)
      flash = await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
      await settle()
      const afterSecondRestart = await rpc({ kind: 'read' })
      expect(afterSecondRestart.accounts.find(a => a.group === 'go-main')!.limit).toBe(4)
    } finally {
      vi.useRealTimers()
      await host.close()
    }
  })
})
