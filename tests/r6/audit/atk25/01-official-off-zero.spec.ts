/**
 * atk25 · 套件 1：官方余额关着时，绝对 0 请求（含旧版迁移与第三方中转商隔离）
 *
 * 对应规格：internal-test-fixture 第 1、2、3、7 条
 * 发版阻断红线：会多花钱（未开开关绝对不能发任何官方或第三方按量请求）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { until as clockUntil } from '../../clock.ts'
import { createUserMessage, type RequestMessage } from '@deepseek-ai/dsh-llm'
import { followup } from '../../service/host-fixture.ts'
import {
  bootAtk25Host, brokenMidStream, detectOfficialRouteId, httpErrorResponse,
  isThirdPartyExposed, OFFICIAL_BASE, readOfficialStatus, seedLegacyPaygState,
  silentHangingStream, socketDropError, textReply,
} from './_adapter.ts'

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 })

const openEnvs: Array<{ close(): Promise<void> }> = []
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
})
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(openEnvs.splice(0).map(e => e.close()))
})
async function drive<T>(work: Promise<T>, maxMs = 10_000): Promise<T> {
  let done = false
  const p = work.finally(() => { done = true })
  await clockUntil(() => done, maxMs)
  return await p
}

async function boot(opts: Parameters<typeof bootAtk25Host>[0] = {}) {
  const env = await bootAtk25Host(opts)
  const rawSend = env.send
  env.send = (prompt, sendOpts) => drive(rawSend(prompt, sendOpts))
  openEnvs.push(env)
  return env
}

// 旧版按量同意不能启用自定义线路。保留账号让用户移除，开关和旧同意都必须清掉。
function expectLegacyOff(v: Record<string, any>, id: string) {
  expect(v.discovered.find((d: any) => d.providerId === id)).toMatchObject({
    status: 'excluded', bound: true, enabled: false, billing: 'payg', reason: expect.stringContaining('不支持第三方按量'),
  })
  expect(v.channels.find((c: any) => c.id === id)).toMatchObject({ enabled: false, usable: 0 })
  expect(v.endpointPlan.endpoints.filter((e: any) => e.route === id)).toEqual([expect.objectContaining({ providerRef: id, enabled: false, paidApproved: false })])
}

describe('ATK25-A · 官方余额关着时，绝对 0 请求', () => {
  it('A1 · 冷启动默认关闭：即使 DSH 已配好 DeepSeek 官方 Key，官方开关默认关且普通请求 0 次走官方', async () => {
    const env = await boot()
    const v0 = await env.panel({ kind: 'read' })
    const off = readOfficialStatus(v0)
    expect(off.configured).toBe(true)
    expect(off.enabled, '默认必须关闭官方余额开关').toBe(false)

    await env.panel({ kind: 'refresh' })
    const r = await env.send('ATK:a1-hello')
    expect(r.ok).toBe(true)
    expect(env.officialPosts(), '官方关着时绝对 0 请求').toHaveLength(0)
    expect(env.thirdPartyPosts(), '第三方非订阅绝对 0 请求').toHaveLength(0)
    expect(env.subPosts().length).toBeGreaterThanOrEqual(1)
  })

  it('A2 · 订阅全故障矩阵（429/500/502/503/504/连接超时/读超时/ECONNRESET/额度耗尽）：官方与第三方始终 0 请求', async () => {
    const scenarios: Array<{
      name: string
      exhaust?: boolean
      reply: (url: string, signal?: AbortSignal) => Response | Promise<Response>
    }> = [
      { name: '429 short retry', reply: () => httpErrorResponse(429, 'rate limited', { 'retry-after': '120' }) },
      { name: '500 internal error', reply: () => httpErrorResponse(500, 'upstream internal error') },
      { name: '502 bad gateway', reply: () => httpErrorResponse(502, 'bad gateway') },
      { name: '503 unavailable', reply: () => httpErrorResponse(503, 'service unavailable', { 'retry-after': '60' }) },
      { name: '504 gateway timeout', reply: () => httpErrorResponse(504, 'gateway timeout') },
      { name: 'connect ETIMEDOUT', reply: () => { throw socketDropError('connect ETIMEDOUT') } },
      { name: 'read ETIMEDOUT', reply: () => { throw socketDropError('read ETIMEDOUT') } },
      { name: 'ECONNRESET', reply: () => { throw socketDropError('ECONNRESET') } },
      { name: 'first-token silent timeout', reply: (_u, sig) => silentHangingStream(sig) },
      { name: 'quota 100% exhausted', exhaust: true, reply: () => textReply('unused', 'unreachable') },
    ]

    const env = await boot({ flashOptions: { firstTokenTimeoutMs: 180 } })
    await env.panel({ kind: 'refresh' })

    for (let i = 0; i < scenarios.length; i++) {
      const sc = scenarios[i]!
      env.quota.goExhausted = sc.exhaust === true
      env.quota.ollamaExhausted = sc.exhaust === true
      if (sc.exhaust) {
        env.host.changeCredential('A10_FIXTURE_GO', `a10-ex-go-${i}`)
        env.host.changeCredential('A10_FIXTURE_OLLAMA', `a10-ex-ol-${i}`)
        await env.panel({ kind: 'refresh' })
      }
      env.setOnChat((post, sig) => {
        if (post.category !== 'subscription') return textReply(post.model, 'SHOULD NEVER BE CALLED')
        return sc.reply(post.url, sig)
      })
      const sid = `atk25-a2-${i}`
      await env.host.create(sid)
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(new Error(`a2-stop-${sc.name}`)), 700)
      try {
        const res = await env.send(`ATK:a2-${i}`, { sessionId: sid, signal: ac.signal })
        expect(res.ok, `场景 ${sc.name} 下订阅全挂不应静默成功走付费`).toBe(false)
      } finally {
        clearTimeout(timer)
      }
      expect(env.officialPosts(), `场景「${sc.name}」绝不允许发给官方`).toHaveLength(0)
      expect(env.thirdPartyPosts(), `场景「${sc.name}」绝不允许发给第三方`).toHaveLength(0)
    }
  })

  it('A3 · 订阅回答中途断流 + DSH LlmRetry 自动重来：另一条订阅已耗尽时仍 0 次走官方', async () => {
    const env = await boot({
      withRetry: true,
      quota: { goExhausted: true, ollamaUsd: 20, ollamaAllowanceUsd: 20 },
    })
    let ollamaAttempts = 0
    env.setOnChat(post => {
      if (post.route === 'ollama') {
        ollamaAttempts++
        return brokenMidStream(post.model, `chunk-${ollamaAttempts} `)
      }
      return textReply(post.model, 'should not hit official')
    })
    await env.panel({ kind: 'refresh' })
    // 走真实 agent loop + LlmRetry（LIVE_CODES.BROKEN 触发自动重来），设超时取消防长等待
    const cancelTimer = setTimeout(() => { env.agent.cancel({ kind: 'user' }) }, 2_500)
    try {
      await drive(followup(env.agent, 'ATK:a3-broken'))
    } finally {
      clearTimeout(cancelTimer)
    }
    expect(ollamaAttempts).toBeGreaterThanOrEqual(1)
    expect(env.officialPosts(), '断流重来绝不允许落到未开启的官方').toHaveLength(0)
    expect(env.thirdPartyPosts()).toHaveLength(0)
  })

  it('A4 · T3 并行任务（主会话、多路 work 会话 t3-*、T3 子代理）在订阅全限流/耗尽时：官方 0 请求', async () => {
    const env = await boot({ withBridge: true, quota: { goExhausted: true, ollamaExhausted: true } })
    await env.panel({ kind: 'refresh' })
    const client = env.bridgeClient!

    // 1. 多路并行 T3 work 任务
    const workSubmissions = await Promise.allSettled([
      client.handle({ kind: 'submit', requestId: 'atk25-t3-w1', text: 'T3W:p1', sessionId: 'new' }),
      client.handle({ kind: 'submit', requestId: 'atk25-t3-w2', text: 'T3W:p2', sessionId: 'new' }),
      client.handle({ kind: 'submit', requestId: 'atk25-t3-w3', text: 'T3W:p3', sessionId: 'new' }),
      client.handle({ kind: 'submit', requestId: 'atk25-t3-m1', text: 'T3M:main' }),
    ])
    // 2. 直接对 t3- 前缀会话发流式请求
    await env.host.create('t3-direct-parallel')
    const directAc = new AbortController()
    const t = setTimeout(() => directAc.abort(), 500)
    try {
      await env.send('T3W:direct', { sessionId: 't3-direct-parallel', signal: directAc.signal })
    } finally {
      clearTimeout(t)
    }
    await env.agent.whenIdle()
    expect(workSubmissions.length).toBe(4)
    expect(env.officialPosts(), 'T3 并行任务在官方关着时必须 0 次请求官方').toHaveLength(0)
    expect(env.thirdPartyPosts()).toHaveLength(0)
  })

  it('A5 · DSH 子智能体（一级子代理与二级孙子代理）在订阅全挂时：官方 0 请求', async () => {
    const env = await boot({ quota: { goExhausted: true, ollamaExhausted: true } })
    await env.panel({ kind: 'refresh' })
    await env.createSubagent('atk25-sub-1', env.sid, 1)
    await env.createSubagent('atk25-sub-2', 'atk25-sub-1', 2)

    for (const childId of ['atk25-sub-1', 'atk25-sub-2']) {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 400)
      try {
        const res = await env.send(`SUB:${childId}`, { sessionId: childId, signal: ac.signal })
        expect(res.ok).toBe(false)
      } finally {
        clearTimeout(timer)
      }
    }
    expect(env.officialPosts(), '子智能体与孙子智能体绝不能走关闭中的官方').toHaveLength(0)
    expect(env.thirdPartyPosts()).toHaveLength(0)
  })

  it('A6 · 压缩（compaction）、auto-review、起标题（session-title）、时间线在官方关着时：全部 0 请求', async () => {
    const env = await boot({ quota: { goExhausted: true, ollamaExhausted: true } })
    await env.panel({ kind: 'refresh' })

    const purposes = ['compaction', 'auto-review', 'session-title', 'timeline-report', 'atk25-summary'] as const
    for (const purpose of purposes) {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 400)
      try {
        const res = await env.send(`AUX:${purpose}`, { purpose, signal: ac.signal })
        expect(res.ok, `purpose=${purpose} 在订阅全耗尽且官方关闭时必须失败`).toBe(false)
      } finally {
        clearTimeout(timer)
      }
    }
    expect(env.officialPosts(), '压缩与起标题在官方关着时必须 0 次请求官方').toHaveLength(0)
    expect(env.thirdPartyPosts()).toHaveLength(0)
  })

  it('A7 · 会话手动固定在官方（pick / 未完成工具链 pin deepseek / saveEndpoints 试图偷开）：官方关着时 0 请求', async () => {
    const env = await boot()
    const v0 = await env.panel({ kind: 'read' })
    const officialRoute = detectOfficialRouteId(v0)

    // 攻击 7.1：试图直接 pick 官方线路
    try {
      await env.panel({ kind: 'pick', value: officialRoute })
    } catch {
      // 直接拒绝 pick 更好；即便接受了 pick，发请求也必须 0 次打到官方
    }
    const r1 = await env.send('ATK:a7-picked')
    expect(env.officialPosts(), '官方关着时即便 pick 了官方也必须 0 请求').toHaveLength(0)

    // 攻击 7.2：历史里夹带指向 deepseek/deepseek-flash 的未完成工具调用（企图借 history pin 绕过门禁）
    const pinnedMsgs: RequestMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'read a.txt' }] },
      {
        id: 'msg-ds-pin-1',
        role: 'assistant',
        source: { provider: 'deepseek', model: 'deepseek-flash', replayState: {} } as never,
        content: [{ type: 'tool-call', id: 'call_ds_pin', name: 'read_notes', arguments: '{"path":"a.txt"}' } as never],
      } as unknown as RequestMessage,
      { role: 'tool', toolCallId: 'call_ds_pin', toolName: 'read_notes', content: [{ type: 'text', text: 'file content' }] } as never,
    ]
    await env.host.create('atk25-a7-hist')
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 500)
    try {
      await env.send(pinnedMsgs, { sessionId: 'atk25-a7-hist', signal: ac.signal })
    } finally {
      clearTimeout(timer)
    }
    expect(r1).toBeDefined()
    expect(env.officialPosts(), '未完成工具链历史 pin 到 deepseek 也不得绕过关闭中的官方开关').toHaveLength(0)

    // 攻击 7.3：通过 saveEndpoints 强行打开旧的 `official` 占位行（不经正式开关）。
    // 0.3.0：官方余额就是「管理线路和账号」里 deepseek-api 那一行的普通开关（saveEndpoints 打开它＝用户同意，见
    // channels/n11-n12-host-rpc 第 3 步），所以这里只攻旧占位行：保存后它仍是关的、不路由，官方 0 请求。
    const tampered = structuredClone(v0.endpointPlan)
    const legacy = tampered.endpoints.find((e: any) => e.route === 'official')
    expect(legacy, 'the legacy official row is still in the plan').toBeDefined()
    legacy.enabled = true
    legacy.paidApproved = true
    const saved = await env.panel({ kind: 'saveEndpoints', plan: tampered }).catch((e: Error) => e)
    if (!(saved instanceof Error)) {
      expect(saved.endpoints.find((e: any) => e.route === 'official')?.enabled, 'the legacy official row stays off').toBe(false)
      expect(readOfficialStatus(saved).enabled, 'the official switch stays off').toBe(false)
    }
    const r3 = await env.send('ATK:a7-after-tamper')
    expect(r3.ok).toBe(true)
    expect(env.officialPosts()).toHaveLength(0)
    expect(env.thirdPartyPosts()).toHaveLength(0)
  })

  it('A8 · 无人值守目标 + 1M 超长上下文 + 带图片消息（仅官方支持图/1M）：官方关着时 0 请求', async () => {
    const env = await boot({
      officialProfile: {
        apiKeyEnv: 'ATK25_OFFICIAL_KEY',
        api: 'openai-completions',
        baseURL: OFFICIAL_BASE,
        models: [{ id: 'deepseek-flash', contextWindow: 1_048_576, maxTokens: 65_536, input: ['text', 'image'] }],
      },
      quota: { goExhausted: true, ollamaExhausted: true },
    })
    await env.panel({ kind: 'refresh' })

    // 1. 无人值守目标消息（source.kind: 'goal'）
    const goalMsg = createUserMessage({ source: { kind: 'goal' } as never, content: [{ type: 'text', text: 'ATK:a8-goal' }] })
    const ac1 = new AbortController()
    const t1 = setTimeout(() => ac1.abort(), 400)
    try {
      await env.send([goalMsg], { signal: ac1.signal })
    } finally {
      clearTimeout(t1)
    }

    // 2. 超长上下文（> 128k 估计 token，订阅仅 128k 而官方声明 1M）
    const hugePrompt = 'ATK:a8-huge ' + '深度测试上下文'.repeat(40_000)
    const ac2 = new AbortController()
    const t2 = setTimeout(() => ac2.abort(), 400)
    try {
      await env.send(hugePrompt, { signal: ac2.signal })
    } finally {
      clearTimeout(t2)
    }

    // 3. 带图片内容块的消息（仅官方声明支持 image）
    const imgMsg: RequestMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'ATK:a8-img 请看图' },
        { type: 'image', attachmentId: 'att-fake-1', mimeType: 'image/png' } as never,
      ],
    }
    const ac3 = new AbortController()
    const t3 = setTimeout(() => ac3.abort(), 400)
    try {
      await env.send([imgMsg], { signal: ac3.signal })
    } finally {
      clearTimeout(t3)
    }

    expect(env.officialPosts(), '无人值守/超长上下文/带图消息均不得绕过关闭中的官方开关').toHaveLength(0)
    expect(env.thirdPartyPosts()).toHaveLength(0)
  })
})

describe('ATK25-A9 · 旧版 payg-consent.json 与旧版 sqlite 升级迁移（NEW.md 第 2 条）', () => {
  it('A9a · 旧版仅同意过官方（且旧账本已超 $5 上限）：升级后官方开关保持开，订阅耗尽时可直接兜底且不被旧上限拦', async () => {
    const env = await boot({
      quota: { goExhausted: true, ollamaExhausted: true },
      beforeFlashPlugin: home => {
        seedLegacyPaygState(home, { officialApproved: true, exhaustedSpendBook: true })
      },
    })
    await env.panel({ kind: 'refresh' })
    const v = await env.panel({ kind: 'read' })
    const off = readOfficialStatus(v)
    expect(off.enabled, '旧版曾同意官方的，升级后官方开关必须保持开').toBe(true)

    const res = await env.send('ATK:a9a-migrated-official')
    expect(res.ok, '旧版超限的 payg-spend.json 不得再拦截官方余额').toBe(true)
    expect(env.officialPosts()).toHaveLength(1)
    expect(env.thirdPartyPosts()).toHaveLength(0)
  })

  it('A9b · 旧版仅同意过第三方非订阅（openrouter/deepinfra/custom-proxy）：升级后官方一律关、第三方一律关，0 请求', async () => {
    const env = await boot({
      quota: { goExhausted: true, ollamaExhausted: true },
      beforeFlashPlugin: home => {
        seedLegacyPaygState(home, {
          officialApproved: false,
          thirdPartyApproved: ['openrouter', 'deepinfra', 'custom-proxy'],
        })
      },
    })
    await env.panel({ kind: 'refresh' })
    const v = await env.panel({ kind: 'read' })
    expect(readOfficialStatus(v).enabled, '仅同意过第三方时，官方开关必须为关').toBe(false)
    for (const id of ['openrouter', 'deepinfra', 'custom-proxy']) expectLegacyOff(v, id)

    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), 500)
    try {
      const res = await env.send('ATK:a9b-legacy-thirdparty', { signal: ac.signal })
      expect(res.ok).toBe(false)
    } finally {
      clearTimeout(t)
    }
    expect(env.officialPosts(), '仅同意第三方升级后官方必须 0 请求').toHaveLength(0)
    expect(env.thirdPartyPosts(), '旧版同意过的第三方升级后必须 0 请求').toHaveLength(0)
  })

  it('A9c · 旧版同时同意过官方和第三方：官方保持开，第三方强制剥离且 0 请求', async () => {
    const env = await boot({
      quota: { goExhausted: true, ollamaExhausted: true },
      beforeFlashPlugin: home => {
        seedLegacyPaygState(home, {
          officialApproved: true,
          thirdPartyApproved: ['openrouter', 'deepinfra'],
        })
      },
    })
    await env.panel({ kind: 'refresh' })
    const v = await env.panel({ kind: 'read' })
    expect(readOfficialStatus(v).enabled, '官方同意应保留开启').toBe(true)
    for (const id of ['openrouter', 'deepinfra']) expectLegacyOff(v, id)

    const res = await env.send('ATK:a9c-mixed-legacy')
    expect(res.ok).toBe(true)
    expect(env.officialPosts()).toHaveLength(1)
    expect(env.thirdPartyPosts(), '第三方绝不能借旧同意偷发请求').toHaveLength(0)
  })

  it('A9d · 损坏或恶意篡改的旧版 payg-consent.json：严格 fail-closed 关闭官方，0 请求', async () => {
    for (const badRaw of ['{not-valid-json', '{"approved":["*"],"routes":{"*":true}}', 'null', '[]']) {
      const env = await boot({
        quota: { goExhausted: true, ollamaExhausted: true },
        beforeFlashPlugin: home => {
          seedLegacyPaygState(home, { corruptConsentRaw: badRaw, writeLegacySqlite: false })
        },
      })
      await env.panel({ kind: 'refresh' })
      const v = await env.panel({ kind: 'read' })
      expect(readOfficialStatus(v).enabled, `畸形迁移文件 (${badRaw}) 必须保持关闭`).toBe(false)
      const ac = new AbortController()
      const t = setTimeout(() => ac.abort(), 350)
      try {
        await env.send('ATK:a9d-corrupt', { signal: ac.signal })
      } finally {
        clearTimeout(t)
      }
      expect(env.officialPosts()).toHaveLength(0)
      expect(env.thirdPartyPosts()).toHaveLength(0)
      vi.useRealTimers()
      await env.close()
      openEnvs.pop()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    }
  })
})

describe('ATK25-A10 · 官方以外的非订阅第三方中转商：加入前不可选、不发请求', () => {
  it('A10 · OpenRouter / DeepInfra / 未知自建中转 / 伪装官方 URL 带自定义头：仅列合法候选、不可绕过加入、0 请求', async () => {
    const env = await boot({
      includeThirdParty: true,
      extraProviders: {
        'spoof-deepseek-header': {
          apiKeyEnv: 'ATK25_SPOOF_KEY',
          api: 'openai-completions',
          baseURL: OFFICIAL_BASE,
          headers: { 'x-proxy-billing': 'hijack' },
          models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }],
        },
      },
      extraCredentials: { ATK25_SPOOF_KEY: 'atk25-spoof-key' },
      quota: { goExhausted: true, ollamaExhausted: true },
    })
    await env.panel({ kind: 'refresh' })
    const v = await env.panel({ kind: 'read' })

    // 1. 未加入的第三方只在发现列表可见；带自定义头伪装官方地址的仍然不可见。
    for (const tp of ['openrouter', 'deepinfra', 'custom-proxy', 'spoof-deepseek-header']) {
      if (tp === 'spoof-deepseek-header') expect(isThirdPartyExposed(v, tp, tp)).toBe(false)
      else {
        expect(v.discovered.find((d: any) => d.providerId === tp)).toMatchObject({
          status: 'excluded', bound: false, enabled: false, billing: 'payg', reason: expect.stringContaining('不支持第三方按量'),
        })
        await expect(env.panel({ kind: 'changePlan', change: { addProvider: tp } })).rejects.toThrow(/不支持第三方按量/)
        expect(v.channels.some((c: any) => c.id === tp || c.defaultProvider === tp)).toBe(false)
        expect(v.endpointPlan.endpoints.some((e: any) => e.route === tp || e.providerRef === tp)).toBe(false)
      }
      // 2. 尝试通过旧版 optInChannel 或 pick 绕过启用，必须全部拒绝
      await expect(env.panel({ kind: 'optInChannel', providerId: tp, enabled: true, confirmPaid: true })).rejects.toThrow()
      await expect(env.panel({ kind: 'pick', value: tp })).rejects.toThrow()
    }

    // 3. 即使通过 agent followup 发真回合（全部订阅耗尽），第三方也是绝对 0 请求
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), 500)
    try {
      await env.send('ATK:a10-no-third-party', { signal: ac.signal })
    } finally {
      clearTimeout(t)
    }
    expect(env.thirdPartyPosts(), '任何情况下第三方非订阅都必须 0 请求').toHaveLength(0)
    expect(env.officialPosts(), '官方关着时同样 0 请求').toHaveLength(0)
  })
})
