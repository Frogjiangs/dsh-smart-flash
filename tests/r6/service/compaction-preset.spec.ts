/**
 * 0.2.26「上下文压缩档位」回归与边界验证：
 * - 3 档（balanced 512k / full 线路最小上限 / compact 256k）上报边界与真实 DSH 压缩点公式；
 * - 绝不复发旧版 128k 减输出与余量变负数导致无法压缩的问题；
 * - 配置热生效（同步更新 resolveModelInfo 并广播 llm/models-updated）、原子落盘与重启恢复、坏文件/写盘失败降级；
 * - 挂载真实 DSH 压缩引擎：已有长会话中途切换档位不破坏会话，下一轮自动按新压缩点平滑压缩并继续对话。
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stopwatch } from '../clock.ts'
import { Context } from '@deepseek-ai/cordis'
import { APP_IDENTITY } from '@deepseek-ai/dsh-llm'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { HOST_MARGIN, LIVE_CONTEXT_WINDOW, compactionTriggerTokens, declaredContextWindow, defaultOutput } from '../../../subscription/compaction.ts'
import {
  COMPACTION_PRESETS, DEFAULT_COMPACTION_PRESET, LIVE_MODEL, LIVE_PROVIDER,
  type CompactionPreset, type LiveCommand, type LiveView,
} from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { Lines } from '../../../subscription/lines.ts'
import { request } from '../../../src/client/remote.ts'
import { hostFixture, OLLAMA_MODEL, followup, textReply } from './host-fixture.ts'

/** 正在跑的这个 DSH 在哪里压缩（0.3 和 0.4 算法不同，上面那道题逐个数对过）。 */
const trigger = (window: number) => compactionTriggerTokens(window, APP_IDENTITY.version)
const DSH_ROOT = 'E:/APP/DeepSeek Harness/resources/app/dsh/node_modules/@deepseek-ai'
const loadDsh = (pkg: string) => import(pathToFileURL(`${DSH_ROOT}/${pkg}/lib/index.js`).href)

const open: Array<{ close(): Promise<unknown> }> = []
afterEach(async () => { await Promise.all(open.splice(0).map(h => h.close())) })

const millionOllama = {
  'ollama-cloud': {
    apiKeyEnv: 'A10_FIXTURE_OLLAMA', api: 'openai-completions', baseURL: 'https://ollama.com/v1',
    models: [{ id: OLLAMA_MODEL, contextWindow: 1_000_000, maxTokens: 65_536 }],
  } as never,
}

const isCompactionWire = (body: { messages: Array<Record<string, unknown>> }) =>
  JSON.stringify(body.messages.at(-1)).includes('CONTEXT CHECKPOINT COMPACTION')

function sseReply(model: string, text: string, prompt = 1_000, completion = 30) {
  const frames = [
    { delta: { role: 'assistant', content: text } },
    { delta: {}, finish: 'stop' },
  ]
  const data = frames.map(({ delta, finish }, i) => `data: ${JSON.stringify({
    id: `cmp-${model}`, object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    ...(i === frames.length - 1 ? {
      usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
    } : {}),
  })}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(data, { headers: { 'content-type': 'text/event-stream' } })
}

async function mountRealCompaction(ctx: any) {
  const [TokenMeterMod, PrunerMod, CompactionBasicMod] = await Promise.all([
    loadDsh('dsh-token-meter'),
    loadDsh('dsh-compaction-tool-result-pruner'),
    loadDsh('dsh-compaction-basic'),
  ])
  await ctx.plugin(LlmRetry)
  await ctx.plugin(TokenMeterMod.default)
  await ctx.plugin(PrunerMod.default)
  await ctx.plugin(CompactionBasicMod.default)
}

async function ownerRpc(host: Awaited<ReturnType<typeof hostFixture>>, id: string) {
  const client = new Context()
  open.push({ close: () => client.fiber.dispose() })
  const conn = host.ctx.get('connection')!
  const api = conn.createSharedFetchHandler('/api')
  await client.plugin(TypertRegistry)
  await client.plugin((ctx: Context) => installConnection(ctx, {
    interactions: 'none', location: { hostname: '127.0.0.1' },
    transport: { fetch: async (input, init) => api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), conn.browserPeer), openStream: async function* () {} },
  }))
  await client.plugin(clientGateway)
  const panel = client.plugin({ inject: ['remote'], apply() {} })
  await panel
  return (command: LiveCommand) => request(panel.ctx, id, command) as Promise<LiveView>
}

describe('上下文压缩档位：边界与 128k 不变式', () => {
  it('3 档在 1M 线路上按 512k / 1M / 256k 上报，且真实 DSH 压缩点精确匹配 resolveCompactSpec', () => {
    expect(DEFAULT_COMPACTION_PRESET).toBe('full')
    expect(declaredContextWindow(1_000_000, 'full')).toBe(1_000_000)
    expect(declaredContextWindow(1_000_000, 'balanced')).toBe(512_000)
    expect(declaredContextWindow(1_000_000, 'compact')).toBe(256_000)

    // DSH 0.3.x resolveCompactSpec: min(0.8 * W, W - defaultOutput(W) - 65,536)
    const old = (w: number) => compactionTriggerTokens(w, '0.3.0-rc.2')
    expect([1_000_000, 512_000, 256_000, 128_000].map(old)).toEqual([541_248, 380_928, 124_928, 46_464])
    expect(compactionTriggerTokens(1_000_000, '0.3.0-rc.5')).toBe(541_248)
    // DSH 0.4.x resolveCompactSpec: min(0.9 * W, W - 32,768)
    const now = (w: number) => compactionTriggerTokens(w, '0.4.0-rc.1')
    expect([1_000_000, 512_000, 256_000, 128_000].map(now)).toEqual([900_000, 460_800, 223_232, 95_232])
  })

  it('绝不超过在用线路最小上限，也绝不触发 128k 减输出与余量变负数回归', () => {
    const lineWindows = [0, -1, NaN, Infinity, 64_000, 128_000, 131_072, 196_607, 196_608, 200_000, 256_000, 300_000, 512_000, 1_000_000, 1_048_576]
    for (const preset of COMPACTION_PRESETS) {
      for (const line of lineWindows) {
        const w = declaredContextWindow(line, preset)
        const out = defaultOutput(w)
        const messageBudget = w - out
        const pressureBudget = messageBudget - HOST_MARGIN
        const trigger = compactionTriggerTokens(w, '0.3.0-rc.2')
        const retain = Math.floor(messageBudget * 0.16)
        const later = compactionTriggerTokens(w, '0.4.0-rc.1')
        expect(later, `${preset}@${line}`).toBeGreaterThan(trigger)
        expect(w - later, `${preset}@${line}`).toBeGreaterThanOrEqual(32_768)
        expect(w, `${preset}@${line}`).toBeGreaterThanOrEqual(LIVE_CONTEXT_WINDOW)
        if (Number.isFinite(line) && line >= LIVE_CONTEXT_WINDOW) {
          expect(w, `${preset}@${line}`).toBeLessThanOrEqual(Math.floor(line))
        }
        expect(messageBudget, `${preset}@${line}`).toBeGreaterThan(0)
        expect(pressureBudget, `${preset}@${line}`).toBeGreaterThan(32_000)
        expect(trigger, `${preset}@${line}`).toBeGreaterThan(32_000)
        expect(retain, `${preset}@${line}`).toBeLessThan(trigger)
      }
    }
    // 200k 线路上，balanced 与 compact 都不能虚报超过 200k
    expect(declaredContextWindow(200_000, 'balanced')).toBe(200_000)
    expect(declaredContextWindow(200_000, 'compact')).toBe(200_000)
    // 300k 线路上，balanced 按 300k、compact 按 256k
    expect(declaredContextWindow(300_000, 'balanced')).toBe(300_000)
    expect(declaredContextWindow(300_000, 'compact')).toBe(256_000)
  })
})

describe('上下文压缩档位：热切换、模型目录同步与重启持久化', () => {
  it('热切换立即更新 resolveModelInfo 与视图，并向 DSH 广播 llm/models-updated', async () => {
    const host = await hostFixture(call => textReply(call.body.model), { providers: millionOllama })
    open.push(host)
    await host.ctx.plugin(Flash)

    const updatedProviders: string[] = []
    host.ctx.on('llm/models-updated', provider => { updatedProviders.push(provider) })

    const agent = await host.create('cmp-preset-hot')
    const rpc = await ownerRpc(host, agent.session.id)

    // 0.3.0: a panel read never waits on the lines' model data (atk-school-cq F3, panel-rpc-timeout); the windows are
    // read once DSH asks for the logical model's info, as it does before a conversation uses it. Ask the same way first.
    await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)
    // 默认兼容 0.2.25：full -> 1M
    const v0 = await rpc({ kind: 'read' })
    expect(v0.compaction).toEqual({
      preset: 'full', declaredWindow: 1_000_000, lineWindow: 1_000_000, triggerTokens: trigger(1_000_000),
    })
    expect((await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)).context?.contextWindow).toBe(1_000_000)

    // 切到 balanced -> 512k
    const v1 = await rpc({ kind: 'setCompactionPreset', preset: 'balanced' })
    expect(v1.compaction).toEqual({
      preset: 'balanced', declaredWindow: 512_000, lineWindow: 1_000_000, triggerTokens: trigger(512_000),
    })
    const info1 = await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)
    expect(info1.context?.contextWindow).toBe(512_000)
    expect(info1.defaultMaxTokens).toBe(65_536)
    expect(updatedProviders).toEqual([LIVE_PROVIDER])

    // 重复选同一档位不重复发事件
    await rpc({ kind: 'setCompactionPreset', preset: 'balanced' })
    expect(updatedProviders).toEqual([LIVE_PROVIDER])

    // 切到 compact -> 256k
    const v2 = await rpc({ kind: 'setCompactionPreset', preset: 'compact' })
    expect(v2.compaction).toEqual({
      preset: 'compact', declaredWindow: 256_000, lineWindow: 1_000_000, triggerTokens: trigger(256_000),
    })
    const info2 = await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)
    expect(info2.context?.contextWindow).toBe(256_000)
    expect(info2.defaultMaxTokens).toBe(65_536)
    expect(updatedProviders).toEqual([LIVE_PROVIDER, LIVE_PROVIDER])

    // 切回 full -> 1M
    const v3 = await rpc({ kind: 'setCompactionPreset', preset: 'full' })
    expect(v3.compaction?.declaredWindow).toBe(1_000_000)
    expect(v3.compaction?.triggerTokens).toBe(trigger(1_000_000))
    expect((await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)).defaultMaxTokens).toBe(393_216)
    expect((await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)).context?.contextWindow).toBe(1_000_000)
    expect(updatedProviders).toHaveLength(3)

    // 非法档位被拒且不破坏原设置
    await expect(rpc({ kind: 'setCompactionPreset', preset: 'huge' as CompactionPreset })).rejects.toThrow('不支持的压缩档位')
    expect((await rpc({ kind: 'read' })).compaction?.preset).toBe('full')
  })

  it('在 128k 混合线路下切任意档位都按 128k 安全上报，不会把预留减成负数', async () => {
    const host = await hostFixture(call => textReply(call.body.model)) // default fixture: Go 1M + Ollama 128k
    open.push(host)
    await host.ctx.plugin(Flash)
    const agent = await host.create('cmp-128k-safe')
    const rpc = await ownerRpc(host, agent.session.id)

    for (const preset of ['balanced', 'compact', 'full'] as const) {
      const view = await rpc({ kind: 'setCompactionPreset', preset })
      expect(view.compaction).toEqual({
        preset, declaredWindow: 128_000, lineWindow: 128_000, triggerTokens: trigger(128_000),
      })
      const info = await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)
      expect(info.context?.contextWindow).toBe(128_000)
      expect(info.defaultMaxTokens).toBe(16_000)
      expect(info.context!.contextWindow - info.defaultMaxTokens! - HOST_MARGIN).toBe(46_464)
    }
  })

  it('落盘后卸载再重启插件恢复所选档位，坏文件安全回退默认，写盘失败保持原值', async () => {
    const host = await hostFixture(call => textReply(call.body.model), { providers: millionOllama })
    open.push(host)
    let plugin = await host.ctx.plugin(Flash)
    const agent = await host.create('cmp-persist')
    const rpc = await ownerRpc(host, agent.session.id)

    await rpc({ kind: 'setCompactionPreset', preset: 'balanced' })
    const file = join(host.home, 'state', 'smart-flash-subscriptions', 'compaction-preset.json')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ preset: 'balanced' })

    // 模拟重启：卸载并重新挂载插件
    await plugin.dispose()
    plugin = await host.ctx.plugin(Flash)
    expect((await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)).context?.contextWindow).toBe(512_000)
    expect((await rpc({ kind: 'read' })).compaction?.preset).toBe('balanced')

    // 模拟磁盘写失败（把目标路径占成目录）：报错且内存不脏
    rmSync(file, { force: true })
    mkdirSync(file, { recursive: true })
    await expect(rpc({ kind: 'setCompactionPreset', preset: 'compact' })).rejects.toThrow('设置没存上')
    expect((await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)).context?.contextWindow).toBe(512_000)
    rmSync(file, { recursive: true, force: true })

    // 模拟坏文件 / 未知值：重启后安全回退到默认 full，不崩启动
    writeFileSync(file, '{broken-json', 'utf8')
    await plugin.dispose()
    plugin = await host.ctx.plugin(Flash)
    expect((await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)).context?.contextWindow).toBe(1_000_000)

    writeFileSync(file, JSON.stringify({ preset: 'future-mode' }), 'utf8')
    await plugin.dispose()
    await host.ctx.plugin(Flash)
    expect((await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)).context?.contextWindow).toBe(1_000_000)
  })
})

describe('上下文压缩档位：真实 DSH 压缩引擎热切换不破坏已有会话', () => {
  it('已有会话涨过 balanced 的压缩点（full 下未压缩），切到 balanced 后下一轮自动平滑压缩并继续对话', async () => {
    const host = await hostFixture(call => {
      if (isCompactionWire(call.body)) return sseReply(call.body.model, 'Checkpoint after switching to balanced.', 60_000, 40)
      return sseReply(call.body.model, 'Continuing after preset switch.', 60_000, 40)
    }, { providers: millionOllama })
    open.push(host)
    await mountRealCompaction(host.ctx)
    await host.ctx.plugin(Flash)

    const agent = await host.create('cmp-mid-session-switch')
    const rpc = await ownerRpc(host, agent.session.id)
    // 两轮加起来刚过 balanced 的压缩点、离 full 的还远：0.3 约 42 万，0.4 约 51 万 token（4 个英文字符算 1 个）。
    const bigTurn = 'const stepValue = 1234567890;\n'.repeat(Math.round(trigger(512_000) * 0.55 * 4 / 30))
    await followup(agent, 'T1:\n' + bigTurn)
    await followup(agent, 'T2:\n' + bigTurn)

    // 在 full（1M）下还不应触发压缩
    let events = await agent.session.readEvents()
    expect(events.filter(e => (e.type as string) === 'compaction/summary')).toHaveLength(0)

    // 中途热切到 balanced（512k）
    await rpc({ kind: 'setCompactionPreset', preset: 'balanced' })

    // 同一已有会话发 T3：应立即按 512k 触发压缩、不报错、并顺利回答
    await followup(agent, 'T3: keep working under balanced')
    events = await agent.session.readEvents()
    expect(events.filter(e => (e.type as string) === 'compaction/summary')).toHaveLength(1)
    expect(events.filter(e => e.type === 'turn/end').every(e => e.data.reason.kind === 'completed')).toBe(true)
    // request/context 已同步记录新的 512k 上下文窗口
    const ctxEvents = events.filter(e => e.type === 'request/context')
    expect(ctxEvents.at(-1)?.data).toMatchObject({ provider: LIVE_PROVIDER, model: LIVE_MODEL, contextWindow: 512_000 })

    // 继续发 T4 确认会话完全健康
    await followup(agent, 'T4: still healthy')
    const finalEvents = await agent.session.readEvents()
    expect(finalEvents.filter(e => e.type === 'assistant/message')).toHaveLength(4)
    expect(finalEvents.filter(e => e.type === 'turn/end').at(-1)?.data.reason).toEqual({ kind: 'completed' })
  })

  it('compact（256k）到这个 DSH 的压缩点就触发自动压缩', async () => {
    const host = await hostFixture(call => {
      if (isCompactionWire(call.body)) return sseReply(call.body.model, 'Compact checkpoint summary.', 20_000, 30)
      return sseReply(call.body.model, 'OK under compact.', 20_000, 30)
    }, { providers: millionOllama })
    open.push(host)
    await mountRealCompaction(host.ctx)
    await host.ctx.plugin(Flash)

    const agent = await host.create('cmp-compact-trigger')
    const rpc = await ownerRpc(host, agent.session.id)
    await rpc({ kind: 'setCompactionPreset', preset: 'compact' })

    // 一轮不到压缩点，两轮超过，第三条触发压缩。
    const most = 'export const payload = "abcdef0123456789";\n'.repeat(Math.round(trigger(256_000) * 0.55 * 4 / 43))
    await followup(agent, 'C1:\n' + most)
    expect((await agent.session.readEvents()).filter(e => (e.type as string) === 'compaction/summary')).toHaveLength(0)

    await followup(agent, 'C2:\n' + most)
    await followup(agent, 'C3: trigger compact')
    const events = await agent.session.readEvents()
    expect(events.filter(e => (e.type as string) === 'compaction/summary')).toHaveLength(1)
    expect(events.filter(e => e.type === 'turn/end').every(e => e.data.reason.kind === 'completed')).toBe(true)
  })
})

describe('上下文压缩档位：面板首次读取与线路窗口缓存（卡 E）', () => {
  it('刚启动、没发过消息，第一次读面板就是真实的窗口和压缩点', async () => {
    const host = await hostFixture(call => textReply(call.body.model), { providers: millionOllama })
    open.push(host)
    const stateDir = join(host.home, 'state', 'smart-flash-subscriptions')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, 'compaction-preset.json'), JSON.stringify({ preset: 'balanced' }), 'utf8')
    await host.ctx.plugin(Flash)
    const agent = await host.create('cmp-first-panel-read')
    const rpc = await ownerRpc(host, agent.session.id)
    const view = await rpc({ kind: 'read' })
    expect(view.compaction).toEqual({
      preset: 'balanced', declaredWindow: 512_000, lineWindow: 1_000_000, triggerTokens: trigger(512_000),
    })
  })

  it('线路模型读取一直不返回（且不理中止信号）时，面板约 2 秒仍能返回', async () => {
    const host = await hostFixture(call => textReply(call.body.model), { providers: millionOllama })
    open.push(host)
    type Resolve = (provider: string, model: string, signal?: AbortSignal) => Promise<unknown>
    const llm = host.ctx.llm as unknown as { resolveModelInfo: Resolve }
    const real: Resolve = llm.resolveModelInfo.bind(llm)
    llm.resolveModelInfo = (provider, model, signal) => {
      if (provider !== LIVE_PROVIDER) return new Promise<never>(() => {})
      return real(provider, model, signal)
    }
    await host.ctx.plugin(Flash)
    const agent = await host.create('cmp-first-read-timeout')
    const rpc = await ownerRpc(host, agent.session.id)
    const started = performance.now(), took = stopwatch()
    const view = await rpc({ kind: 'read' })
    const elapsed = performance.now() - started, own = took()
    expect(view.pick).toBe('auto')
    expect(elapsed).toBeGreaterThanOrEqual(1_800)
    expect(own).toBeLessThan(4_500)
  }, 15_000)

  it('读过一次后再读面板，不重复读取线路窗口', async () => {
    const host = await hostFixture(call => textReply(call.body.model), { providers: millionOllama })
    open.push(host)
    type Resolve = (provider: string, model: string, signal?: AbortSignal) => Promise<unknown>
    const llm = host.ctx.llm as unknown as { resolveModelInfo: Resolve }
    const real: Resolve = llm.resolveModelInfo.bind(llm)
    const calls: string[] = []
    llm.resolveModelInfo = (provider, model, signal) => {
      if (provider !== LIVE_PROVIDER) calls.push(provider)
      return real(provider, model, signal)
    }
    // Keep the panel's own quota refreshes from bumping the window key between the two reads.
    const seen = vi.spyOn(Lines.prototype, 'seen').mockImplementation(() => {})
    try {
      await host.ctx.plugin(Flash)
      const agent = await host.create('cmp-window-cache')
      const rpc = await ownerRpc(host, agent.session.id)
      const first = await rpc({ kind: 'read' })
      expect(first.compaction?.lineWindow).toBe(1_000_000)
      const reads = calls.length
      expect(reads).toBeGreaterThan(0)
      const second = await rpc({ kind: 'read' })
      expect(second.compaction?.lineWindow).toBe(1_000_000)
      expect(calls.length).toBe(reads)
    } finally {
      seen.mockRestore()
    }
  })
})
