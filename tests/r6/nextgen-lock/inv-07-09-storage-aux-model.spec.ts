/**
 * Smart Flash 大换代重构第一把锁（Wave 0 · w0-3）：黑盒不变量 INV-07 / INV-08 / INV-09
 *
 * - INV-07：日志尾行 \0 损坏自愈 + 瞬时 stat 失败不删历史日志 + 原子写盘 .bak 抗损保 officialOff 防扣锁
 * - INV-08：aux=1 三档彻底隔离（失败不污染健康/冷却/并发、永不溢出官方付费线、长 aux 绑定主会话热端点）+ 隔离商前台 home 软预留
 * - INV-09：禁止 giveModels 无归属越界改写宿主 llm-pi-ai + 未勾选模型带图不引发 UNKNOWN_MODEL 清框丢话 + 停用、退出时一个设置都不改
 *
 * 所有测试均使用独立临时目录（mkdtempSync），绝不触碰真实 ~/.dsh 或日用配置。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { appendFile, mkdir, readdir, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import { createUserMessage, type ImageBlock, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { request as remoteRequest } from '../../../src/client/remote.ts'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { defaultEndpoints, type EndpointConfig, type EndpointPlan } from '../../../src/endpoints.ts'
import { catalogOf } from '../../../subscription/accounts.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveBinding, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import { readState, writeState } from '../../../subscription/files.ts'
import { LiveFlashAdapter } from '../../../subscription/flash-model.ts'
import * as Flash from '../../../subscription/index.ts'
import { Lines, type Target } from '../../../subscription/lines.ts'
import { createRunLog, type RunLogFs } from '../../../subscription/run-log.ts'
import { followup, GO_MODEL, hostFixture, OLLAMA_MODEL, textReply } from '../service/host-fixture.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const closers: Array<() => void | Promise<void>> = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  while (closers.length > 0) {
    const fn = closers.pop()!
    try { await fn() } catch { /* ignore test cleanup errors */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }) } catch { /* ignore */ }
  }
})

type Host = Awaited<ReturnType<typeof hostFixture>>

async function openOwnerRpc(host: Host, sessionId: string) {
  const client = new Context()
  closers.push(() => client.fiber.dispose())
  const conn = host.ctx.get('connection')!
  const api = conn.createSharedFetchHandler('/api')
  await client.plugin(TypertRegistry)
  await client.plugin((ctx: Context) => installConnection(ctx, {
    interactions: 'none',
    location: { hostname: '127.0.0.1' },
    transport: {
      fetch: async (input, init) => api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), conn.browserPeer),
      openStream: async function* () {},
    },
  }))
  await client.plugin(clientGateway)
  const panel = client.plugin({ inject: ['remote'], apply() {} })
  await panel
  return (command: LiveCommand) => remoteRequest(panel.ctx, sessionId, command) as Promise<LiveView>
}

function makePlan(opts: {
  goEnabled?: boolean
  goLimit?: number
  ollamaEnabled?: boolean
  ollamaLimit?: number
  officialOn?: boolean
} = {}): EndpointPlan {
  const base = defaultEndpoints()
  const goLimit = opts.goLimit ?? 3
  const ollamaLimit = opts.ollamaLimit ?? 3
  const officialOn = opts.officialOn === true
  const groups: EndpointPlan['groups'] = [
    ...base.groups.map(g => {
      if (g.route === 'go') return { ...g, limit: goLimit }
      if (g.route === 'ollama') return { ...g, limit: ollamaLimit }
      return g
    }),
    { id: `${OFFICIAL_BALANCE_ROUTE}-main`, route: OFFICIAL_BALANCE_ROUTE, label: '官方默认', limit: 2 },
  ]
  const endpoints: EndpointPlan['endpoints'] = [
    ...base.endpoints.map(ep => {
      if (ep.route === 'go') return { ...ep, enabled: opts.goEnabled ?? true, limit: goLimit, providerRef: 'opencode-go' }
      if (ep.route === 'ollama') return { ...ep, enabled: opts.ollamaEnabled ?? true, limit: ollamaLimit, providerRef: 'ollama-cloud' }
      return { ...ep, enabled: false }
    }),
    {
      id: `${OFFICIAL_BALANCE_ROUTE}-1`,
      label: 'DeepSeek 官方余额',
      route: OFFICIAL_BALANCE_ROUTE,
      group: `${OFFICIAL_BALANCE_ROUTE}-main`,
      limit: 2,
      enabled: officialOn,
      paidApproved: officialOn,
      providerRef: 'deepseek',
    },
  ]
  return { ...base, groups, endpoints }
}

function targetFor(ep: EndpointConfig): Target {
  if (ep.route === 'go') {
    return { route: 'go', provider: ep.providerRef ?? 'opencode-go', model: GO_MODEL, baseURL: 'https://opencode.ai/inference/go/openai/v1' }
  }
  if (ep.route === 'ollama') {
    return { route: 'ollama', provider: ep.providerRef ?? 'ollama-cloud', model: OLLAMA_MODEL, baseURL: 'https://ollama.com/v1' }
  }
  return { route: OFFICIAL_BALANCE_ROUTE, provider: ep.providerRef ?? 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com' }
}

function makeLinesHarness(opts: {
  goEnabled?: boolean
  goLimit?: number
  ollamaEnabled?: boolean
  ollamaLimit?: number
  officialOn?: boolean
  goLeftPct?: number
  ollamaLeftPct?: number
  fixedGroups?: readonly string[]
} = {}) {
  const dir = makeTempDir('sf-inv08-lines-')
  const dbPath = join(dir, 'endpoints.sqlite')
  const linesFile = join(dir, 'lines.json')
  const plan = makePlan(opts)
  const store = new LocalEndpointStore(dbPath, plan)
  store.save(plan)
  const goLeft = opts.goLeftPct ?? 50
  const ollamaLeft = opts.ollamaLeftPct ?? 50
  const check = async (ep: EndpointConfig): Promise<LiveBinding> => {
    const t = targetFor(ep)
    const now = Date.now()
    if (ep.route === 'go') {
      return {
        route: t.route, provider: t.provider, model: t.model, baseURL: t.baseURL, account: t.provider,
        checkedAt: now, eligible: true,
        windows: [
          { key: 'rolling', percent: 10, status: 'ok', resetsAt: new Date(now + 4 * 3_600_000).toISOString() },
          { key: 'monthly', percent: 100 - goLeft, status: 'ok', resetsAt: new Date(now + 30 * 86_400_000).toISOString() },
        ],
      }
    }
    if (ep.route === 'ollama') {
      return {
        route: t.route, provider: t.provider, model: t.model, baseURL: t.baseURL, account: t.provider,
        checkedAt: now, eligible: true,
        includedUsd: ollamaLeft, allowanceUsd: 100,
      }
    }
    return {
      route: t.route, provider: t.provider, model: t.model, baseURL: t.baseURL, account: t.provider,
      checkedAt: now, eligible: true, balanceCny: 100,
    }
  }
  const lines = new Lines({
    store,
    registry: DEFAULT_REGISTRY,
    target: targetFor,
    check,
    contextWindow: () => 1_000_000,
    supportsImage: ep => ep.route === 'go',
    file: linesFile,
    sharePolicyFile: join(dir, 'share-policy.json'),
    modesFile: join(dir, 'limit-modes.json'),
  })
  for (const g of opts.fixedGroups ?? []) {
    const limit = g === 'go-main' ? (opts.goLimit ?? 3) : (opts.ollamaLimit ?? 3)
    lines.setLimitMode(g, 'fixed', limit)
  }
  closers.push(() => {
    lines.dispose()
    store.close()
  })
  return { dir, store, lines, linesFile }
}

function makeSampleImageBlock(): ImageBlock {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const hash = createHash('sha256').update(bytes).digest('hex')
  return {
    type: 'image',
    attachment: {
      attachmentId: `sha256:${hash}` as never,
      mediaType: 'image/png',
      bytes: bytes.byteLength,
      width: 640,
      height: 480,
      name: 'sample.png',
    },
  }
}

// ============================================================================
// INV-07：日志尾行 \0 损坏自愈 + 瞬时 stat 失败不删历史日志 + 原子写盘 .bak 抗损
// ============================================================================
describe('INV-07 · 日志尾行 \\0 损坏自愈与原子写盘抗损', () => {
  it('INV-07a [0.4.70 先红]: run-2026-12-21.jsonl 尾部注入 1,549 个 \\x00 后重启 RunLog 追加新 start 行必须尾行自愈且独立可解析', async () => {
    const dir = makeTempDir('sf-inv07-nul-')
    const logPath = join(dir, 'run-2026-12-21.jsonl')
    const histLine1 = JSON.stringify({ t: '2026-12-21T00:45:00.000+00:00', k: 'start', v: '0.4.70' }) + '\n'
    const histLine2 = JSON.stringify({ t: '2026-12-21T00:45:58.000+00:00', k: 'req', res: 'ok', route: 'go', ep: 'go-1' }) + '\n'
    // 复现 2026-12-21 Kernel-Power 41 断电造成的 1,549 字节尾部 \x00 零填充损坏（无换行）
    const nulTail = Buffer.alloc(1549, 0)
    writeFileSync(logPath, Buffer.concat([Buffer.from(histLine1 + histLine2, 'utf8'), nulTail]))

    // 使用本地时间 2026-12-21 01:00:00，保证任何时区下 localDay(now) 均为 2026-12-21
    const fixedNow = new Date(2026, 11, 21, 1, 0, 0).getTime()
    const log = createRunLog({ dir, version: '0.5.0', now: () => fixedNow })
    await log.flush()
    await log.dispose()

    const rawBuf = readFileSync(logPath)
    const rawText = rawBuf.toString('utf8')
    const rawLines = rawText.split('\n').filter(Boolean)

    // 1. 尾行 \0 损坏必须已被自愈清除，且严禁出现新 start 行粘在 \0 后的连坐损毁
    expect(rawBuf.includes(0), '日志尾部 1,549 个 \\x00 未被自愈清除').toBe(false)
    const parsed: Record<string, unknown>[] = rawLines.map(line => JSON.parse(line) as Record<string, unknown>)

    // 2. 原先合法的历史日志行必须完整保留，新追加的 start 行必须干净独立可解析
    expect(parsed.some(r => r.k === 'start' && r.v === '0.4.70')).toBe(true)
    expect(parsed.some(r => r.k === 'req' && r.ep === 'go-1')).toBe(true)
    expect(parsed.some(r => r.k === 'start' && r.v === '0.5.0')).toBe(true)
  })

  it('INV-07b [0.4.70 先红]: 历史日志遭遇瞬时 stat 失败（EBUSY）时绝不得 unlink 误删历史文件', async () => {
    const dir = makeTempDir('sf-inv07-stat-')
    const histName = 'run-2026-12-20.jsonl'
    const histPath = join(dir, histName)
    const histContent = [
      JSON.stringify({ t: '2026-12-20T12:00:00.000+00:00', k: 'start', v: '0.4.70' }),
      JSON.stringify({ t: '2026-12-20T12:01:00.000+00:00', k: 'req', res: 'ok', route: 'go', ep: 'go-1' }),
    ].join('\n') + '\n'
    writeFileSync(histPath, histContent, 'utf8')

    let failedOnce = false
    const unlinked: string[] = []
    const fsWrapper: RunLogFs = {
      mkdir: target => mkdir(target, { recursive: true, mode: 0o700 }),
      readdir: target => readdir(target),
      size: async file => {
        if (!failedOnce && basename(file) === histName) {
          failedOnce = true
          throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
        }
        return (await stat(file)).size
      },
      unlink: async file => {
        unlinked.push(basename(file))
        await unlink(file)
      },
      append: (file, data) => appendFile(file, data, { encoding: 'utf8', mode: 0o600 }),
    }

    const fixedNow = new Date(2026, 11, 21, 10, 0, 0).getTime()
    const log = createRunLog({ dir, version: '0.5.0', now: () => fixedNow, fs: fsWrapper })
    await log.flush()
    log.command('pick', 'go', 'session-stat-test', 'user')
    await log.flush()
    await log.dispose()

    expect(failedOnce).toBe(true)
    expect(unlinked, '瞬时 stat 失败不应触发 unlink 删除历史日志').not.toContain(histName)
    expect(existsSync(histPath), '历史日志文件必须依然存在').toBe(true)
    expect(readFileSync(histPath, 'utf8')).toBe(histContent)
  })

  it('INV-07c-1 [0.4.70 先红]: writeState 原子写盘维护 .bak，主文件半截损坏时 readState 自动回退 .bak 不丢失 officialOff', () => {
    const dir = makeTempDir('sf-inv07-bak-write-')
    const stateFile = join(dir, 'durable-state.json')
    expect(writeState(stateFile, { version: 1, lines: { 'go-1': { limit: 2 } }, officialOff: true, offBy: 'user' })).toBe(true)
    expect(writeState(stateFile, { version: 1, lines: { 'go-1': { limit: 3 } }, officialOff: true, offBy: 'user' })).toBe(true)
    expect(existsSync(`${stateFile}.bak`), '覆盖写盘后必须存在可回退的 .bak 备份').toBe(true)

    // 模拟断电半截损坏主文件
    writeFileSync(stateFile, '{"version":1,"lines":{"go-1":{"limit":3}},"officialO', 'utf8')
    const recovered = readState(stateFile)
    expect(recovered.ours?.officialOff, '主文件半截损坏后必须回退 .bak 保留 officialOff').toBe(true)
  })

  it('INV-07c-2 [0.4.70 先红]: Lines 启动遇到半截损坏的 lines.json 时自动回退 lines.json.bak 保住 officialOff 防扣锁', () => {
    const dir = makeTempDir('sf-inv07-bak-lines-')
    const dbPath = join(dir, 'endpoints.sqlite')
    const linesPath = join(dir, 'lines.json')
    const plan = makePlan({ goEnabled: true, ollamaEnabled: false, officialOn: true })
    const store = new LocalEndpointStore(dbPath, plan)
    store.save(plan)

    writeFileSync(linesPath, '{"version":1,"lines":{"go-1":{"limit":3}},"offic', 'utf8')
    writeFileSync(
      `${linesPath}.bak`,
      JSON.stringify({ version: 1, lines: { 'go-1': { limit: 3 } }, officialOff: true, offBy: 'user' }),
      'utf8',
    )

    const lines = new Lines({
      store,
      registry: DEFAULT_REGISTRY,
      target: targetFor,
      file: linesPath,
      sharePolicyFile: join(dir, 'share-policy.json'),
      modesFile: join(dir, 'limit-modes.json'),
    })
    closers.push(() => {
      lines.dispose()
      store.close()
    })

    expect(lines.isOfficialEnabled(), 'lines.json 损坏时必须回退 .bak 保持官方余额关闭，严禁静默复活扣费').toBe(false)
  })
})

// ============================================================================
// INV-08：aux=1 三档彻底隔离 + 隔离商前台 home 软预留
// ============================================================================
describe('INV-08 · aux=1 三档彻底隔离与隔离商前台 home 软预留', () => {
  it.each([
    ['HTTP 429 限流', { state: 'refused' as const, reason: 'rate' as const, retryMs: 30_000 }],
    ['HTTP 500 上游错误', { state: 'refused' as const, reason: 'upstream' as const }],
    ['请求超时 (unknown)', { state: 'unknown' as const }],
  ])('INV-08a [0.4.70 先红]: aux=1 失败（%s）绝不得穿透 learn() 令线路进入 rest 冷却或扣减健康度/并发上限', async (_label, failureResult) => {
    const { lines } = makeLinesHarness({
      goEnabled: true,
      goLimit: 3,
      ollamaEnabled: false,
      officialOn: false,
    })

    const ac = new AbortController()
    // 同步占用 1 个主请求槽位，使并发峰值 wasBusy >= 2（验证 429 时也不会把主线并发上限 limit 从 3 砍到 2）
    const heldMain = await lines.acquire('fg-hold', ac.signal, undefined, undefined, { primary: true })
    expect(heldMain.endpointId).toBe('go-1')
    expect(heldMain.admit()).toBe(true)

    const auxSeat = await lines.acquire('fg-hold', ac.signal, undefined, 'session-title', { subscriptionOnly: true })
    expect(auxSeat.endpointId).toBe('go-1')
    expect(auxSeat.admit()).toBe(true)
    auxSeat.finish(failureResult)

    // 取消占位主请求（cancelled 不修改线路健康度，保持观测纯净）
    heldMain.finish({ state: 'cancelled' })

    const goView = lines.view('fg-next').endpoints.find(ep => ep.id === 'go-1')!
    expect(goView.checkState, 'aux 失败不得令线路进入 cooldown/rest').toBe('ok')
    expect(goView.state, 'aux 失败不得令线路状态脱离 ready').toBe('ready')
    expect(goView.retryAtMs, 'aux 失败不得写入冷却截止时间').toBeUndefined()
    expect(goView.limit, 'aux 失败不得扣减线路并发上限').toBe(3)

    // 前台主请求应立即零等待拿到 go-1 槽位
    const nextSeat = await lines.acquire('fg-next', ac.signal, undefined, undefined, {
      primary: true,
      until: Date.now() + 50,
    })
    expect(nextSeat.endpointId).toBe('go-1')
    nextSeat.finish({ state: 'cancelled' })
  })

  it('INV-08b [回归锁]: aux=1 三档（session-title / compaction / auto-review）绝不得溢出至官方付费线，同配置前台主请求可走官方', async () => {
    const host = await hostFixture(
      call => textReply(call.body.model, 'SUB-REPLY'),
      {
        providers: {
          deepseek: {
            apiKeyEnv: 'A10_FIXTURE_DS',
            api: 'openai-completions',
            baseURL: 'https://api.deepseek.com',
            models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }],
          },
        },
        credentials: { A10_FIXTURE_DS: 'test-only-ds-key' },
      },
    )
    closers.push(() => host.close())

    let paidWireCalls = 0
    const innerFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.url === 'https://api.deepseek.com/user/balance' && req.method === 'GET') {
        return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100.00' }] })
      }
      if (req.url.startsWith('https://api.deepseek.com') && req.method === 'POST') {
        paidWireCalls++
        return textReply('deepseek-flash', 'OFFICIAL-PAID-REPLY')
      }
      return innerFetch(input, init)
    })

    const plugin = await host.ctx.plugin(Flash)
    closers.push(() => plugin.dispose())

    const sid = 'inv08-aux-no-paid'
    await host.create(sid)
    const invoke = await openOwnerRpc(host, sid)

    // 关闭所有订阅，仅开启官方付费线（模拟订阅全不可用而官方兜底已开的极端场景）
    const initial = await invoke({ kind: 'read' })
    const subsOffPlan: EndpointPlan = {
      ...initial.endpointPlan,
      endpoints: initial.endpointPlan.endpoints.map(ep =>
        ep.route === 'go' || ep.route === 'ollama' ? { ...ep, enabled: false } : ep,
      ),
    }
    await invoke({ kind: 'saveEndpoints', plan: subsOffPlan })
    await invoke({ kind: 'setOfficial', on: true })

    const sendOne = async (purpose?: string) => {
      const prepared = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(new Error('aux timeout')), 300)
      timer.unref?.()
      const chunks: StreamChunk[] = []
      try {
        for await (const chunk of prepared.stream({
          ...prepared.config,
          sessionId: SessionId(sid),
          signal: ac.signal,
          ...(purpose === undefined ? {} : { purpose: purpose as never }),
          messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'aux isolation check' }] })],
        })) {
          chunks.push(chunk)
        }
      } finally {
        clearTimeout(timer)
      }
      return chunks.at(-1)
    }

    for (const purpose of ['session-title', 'compaction', 'auto-review']) {
      await sendOne(purpose)
      expect(paidWireCalls, `aux(${purpose}) 绝不得溢出至官方付费线`).toBe(0)
    }

    // 对照验证：同一配置下普通前台主请求确实可成功走官方付费线，排除“官方线本身未就绪”的假绿
    const mainEnd = await sendOne(undefined)
    expect(mainEnd).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(paidWireCalls).toBe(1)
  })

  // 固定在非峰时 UTC 20:00（避开 Go UTC 01–10 与 Ollama UTC 12–18），消除全天候时钟漂移
  const OFF_PEAK_UTC = Date.UTC(2026, 11, 21, 20, 0, 0)

  it('INV-08c-1 [回归锁]: 阻塞型长 aux（compaction）在主会话热端点空闲时优先绑定主会话热端点', async () => {
    vi.useFakeTimers({ now: OFF_PEAK_UTC, toFake: ['Date'] })
    const { lines } = makeLinesHarness({
      goEnabled: true,
      goLimit: 2,
      ollamaEnabled: true,
      ollamaLimit: 2,
      goLeftPct: 90,
      ollamaLeftPct: 40,
      fixedGroups: ['go-main', 'ollama-main'],
    })
    await lines.refresh()

    const ac = new AbortController()
    // 建立主会话 s-hot 在 ollama-1 上的热端点归属
    lines.pick('s-hot', 'ollama', 'user')
    const warmSeat = await lines.acquire('s-hot', ac.signal, undefined, undefined, { primary: true })
    expect(warmSeat.endpointId).toBe('ollama-1')
    expect(warmSeat.admit()).toBe(true)
    warmSeat.finish({ state: 'ok' })
    lines.pick('s-hot', 'auto', 'user')

    // compaction 应优先命中主会话热端点 ollama-1，而非跨商跳往余量更高的 go-1
    const compactSeat = await lines.acquire('s-hot', ac.signal, undefined, 'compaction', { subscriptionOnly: true })
    expect(compactSeat.endpointId).toBe('ollama-1')
    compactSeat.finish({ state: 'cancelled' })
  })

  it('INV-08c-2 [0.4.70 先红]: 周期长 aux（session-summary 大上下文）必须优先绑定主会话热端点，不得跨商跳往高余量商撕裂缓存', async () => {
    vi.useFakeTimers({ now: OFF_PEAK_UTC, toFake: ['Date'] })
    const { lines } = makeLinesHarness({
      goEnabled: true,
      goLimit: 2,
      ollamaEnabled: true,
      ollamaLimit: 2,
      goLeftPct: 90,
      ollamaLeftPct: 40,
      fixedGroups: ['go-main', 'ollama-main'],
    })
    await lines.refresh()

    const ac = new AbortController()
    // 主会话 s-long-aux 在 ollama-1 完成答复，建立热缓存端点
    lines.pick('s-long-aux', 'ollama', 'user')
    const mainSeat = await lines.acquire('s-long-aux', ac.signal, undefined, undefined, { primary: true })
    expect(mainSeat.endpointId).toBe('ollama-1')
    expect(mainSeat.admit()).toBe(true)
    mainSeat.finish({ state: 'ok' })
    lines.pick('s-long-aux', 'auto', 'user')

    // 同一主会话发起大上下文周期摘要 aux（ollama-1 完全空闲），必须优先命中热端点 ollama-1 防跨商撕裂缓存
    const longAuxSeat = await lines.acquire('s-long-aux', ac.signal, undefined, 'session-summary', {
      subscriptionOnly: true,
      minContextTokens: 64_000,
    })
    expect(longAuxSeat.endpointId, '长 aux 不得剥离主会话粘性跨商跳往 go-1').toBe('ollama-1')
    longAuxSeat.finish({ state: 'cancelled' })
  })

  it('INV-08d [0.4.70 先红]: 隔离商（Ollama）存在活跃前台 user home 时，bg/t3 最多占 limit-1 槽软预留 1 槽防前台排队卡顿', async () => {
    vi.useFakeTimers({ now: OFF_PEAK_UTC, toFake: ['Date'] })
    const { lines } = makeLinesHarness({
      goEnabled: true,
      goLimit: 3,
      ollamaEnabled: true,
      ollamaLimit: 3,
      goLeftPct: 20,
      ollamaLeftPct: 90,
      fixedGroups: ['go-main', 'ollama-main'],
    })
    await lines.refresh()

    const ac = new AbortController()
    // 前台交互用户会话 u-front 刚在隔离商 ollama-1 上活跃完成一轮，建立活跃前台 home
    lines.pick('u-front', 'ollama', 'user')
    const userSeat1 = await lines.acquire('u-front', ac.signal, undefined, undefined, { primary: true })
    expect(userSeat1.endpointId).toBe('ollama-1')
    expect(userSeat1.admit()).toBe(true)
    userSeat1.finish({ state: 'ok' })
    lines.pick('u-front', 'auto', 'user')

    // 3 路后台/T3 并发同时涌入（此时全局剩余 6 槽，go-1 完全空闲，且非双倍峰时）
    const bgSeats = []
    for (const bgId of ['t3-bg-1', 't3-bg-2', 't3-bg-3']) {
      const seat = await lines.acquire(bgId, ac.signal, undefined, undefined, {
        background: true,
        subscriptionOnly: true,
      })
      expect(seat.admit()).toBe(true)
      bgSeats.push(seat)
    }

    const bgOnOllama = bgSeats.filter(s => s.endpointId === 'ollama-1').length
    expect(bgOnOllama, '隔离商活跃前台 home (limit=3) 必须软预留至少 1 槽，bg/t3 最多占 2 槽').toBeLessThanOrEqual(2)

    // 前台用户立刻发下一句，必须在 0ms 拿到自己的 ollama-1 热槽位，不得因 bg 塞满而排队
    const fgAc = new AbortController()
    const fgTimer = setTimeout(() => fgAc.abort(new Error('foreground blocked by bg flood')), 100)
    fgTimer.unref?.()
    try {
      const userSeat2 = await lines.acquire('u-front', fgAc.signal, undefined, undefined, { primary: true })
      expect(userSeat2.endpointId).toBe('ollama-1')
      userSeat2.finish({ state: 'cancelled' })
    } finally {
      clearTimeout(fgTimer)
      for (const s of bgSeats) s.finish({ state: 'cancelled' })
    }
  })
})

// ============================================================================
// INV-09：禁止越界改写宿主 llm-pi-ai + 无 UNKNOWN_MODEL 安全退场
// ============================================================================
describe('INV-09 · 禁止越界改写宿主 llm-pi-ai 与无 UNKNOWN_MODEL 安全退场', () => {
  it('INV-09a [0.4.70 先红]: 插件启动与配置刷新时，giveModels 不得无归属校验直接篡改宿主非插件控制的 llm-pi-ai 配置', async () => {
    // 预热 pi-ai 目录模块缓存，避免首次动态导入耗时影响等待窗口
    await catalogOf('opencode-go')

    const userOwnedProviders = {
      'opencode-go': {
        apiKeyEnv: 'USER_MANUAL_GO_KEY',
        api: 'openai-completions' as const,
        baseURL: 'https://opencode.ai/inference/go/openai/v1',
        models: [{ id: GO_MODEL, contextWindow: 1_000_000, maxTokens: 65_536 }],
      },
      'ollama-cloud': {
        apiKeyEnv: 'USER_MANUAL_OLLAMA_KEY',
        api: 'openai-completions' as const,
        baseURL: 'https://ollama.com/v1',
        models: [{ id: OLLAMA_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
      },
    }

    const host = await hostFixture(
      call => textReply(call.body.model, 'ok'),
      {
        providers: userOwnedProviders,
        credentials: {
          USER_MANUAL_GO_KEY: 'test-user-go-key',
          USER_MANUAL_OLLAMA_KEY: 'test-user-ollama-key',
        },
        ollamaModels: () => Response.json({ data: [{ id: 'glm-5.3:cloud', name: 'GLM-5.3' }] }),
        mutable: true,
      },
    )
    closers.push(() => host.close())

    // 预先写入已勾选扩展模型 models.json（模拟启动与刷新阶段触发 giveTicked -> giveModels）
    const stateDir = join(host.home, 'state', 'smart-flash-subscriptions')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, 'models.json'), JSON.stringify({ 'glm-5.3': 'GLM-5.3' }), 'utf8')

    const beforeProviders = structuredClone(host.providers())
    const plugin = await host.ctx.plugin(Flash)
    closers.push(() => plugin.dispose())

    // 触发 settings/document-updated 刷新，并留足异步窗口等待 bootProfiles / giveTicked 跑完
    host.ctx.emit('settings/document-updated', 'llm-pi-ai' as never, 1 as never)
    const deadline = Date.now() + 400
    while (Date.now() < deadline && host.mutations.length === 0) {
      await new Promise<void>(resolve => setTimeout(resolve, 20))
    }

    expect(host.mutations, '插件启动/刷新不得无归属校验直接 mutate 宿主 llm-pi-ai').toEqual([])
    expect(host.providers(), '用户自维护的 llm-pi-ai 模型列表必须原封不动').toEqual(beforeProviders)
  })

  it('INV-09b [0.4.70 先红]: 未勾选模型带图计价（imageRequestPricing）与 prepareCall 不得返回 undefined 或抛 UNKNOWN_MODEL 引发清框丢话', async () => {
    // 未勾选任何扩展模型（glm-5.3 不在 otherModels 列表内）
    const adapter = new LiveFlashAdapter()

    // 1. prepareCall 对未勾选模型不得在 DSH 落盘用户输入前抛 UNKNOWN_MODEL
    const prepared = await adapter.prepareCall(LIVE_PROVIDER, 'glm-5.3')
    expect(prepared.model.id).toBe('glm-5.3')

    // 2. 带图请求会同步调用 imageRequestPricing：未勾选模型也必须返回安全文字降级计价对象，绝不得返回 undefined 触发宿主同步抛错丢话
    const pricing = adapter.imageRequestPricing(LIVE_PROVIDER, 'glm-5.3')
    expect(pricing, '未勾选模型的 imageRequestPricing 不得返回 undefined').toBeDefined()
    const priced = pricing!.priceImages([makeSampleImageBlock()])
    expect(priced).toHaveLength(1)
    expect(priced[0]!.visualTokens).toBe(0)
  })

  // 真 DSH 里量过（0.3.0-rc.2、0.4.0-rc.1）：DSH 整个退出时改设置，改不进去也不报错，每次等满 5 秒、被 DSH 强行结束；在插件页停用时，DSH 当场拒绝改设置。
  // 所以停用以后默认模型仍指着 Smart Flash，新对话会写「请选择模型」；说明书写的是先换模型再停用。
  it('INV-09c [0.6.10 改]: 停用插件、退出 DSH 时一个设置都不改，马上收完', async () => {
    for (const how of ['停用插件', '退出 DSH'] as const) {
      const host = await hostFixture(call => textReply(call.body.model, 'ok'), { defaultModel: { provider: LIVE_PROVIDER, model: LIVE_MODEL }, mutable: true })
      closers.push(() => host.close())
      const touched: string[] = []
      host.ctx.settings.mutate = ((ns: string) => { touched.push(ns); return new Promise(() => {}) }) as typeof host.ctx.settings.mutate
      const plugin = await host.ctx.plugin(Flash)
      expect((await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)).id).toBe(LIVE_MODEL)
      const from = performance.now(), down = how === '停用插件' ? plugin.dispose() : host.ctx.fiber.dispose()
      expect(await Promise.race([Promise.resolve(down).then(() => '收完了'), new Promise(r => setTimeout(r, 3_000, '还没收完'))]), how).toBe('收完了')
      expect(performance.now() - from, how).toBeLessThan(2_000)
      expect(touched, how).toEqual([])
    }
  })

  it('INV-09d [回归锁]: 多模型取消勾选后重开历史会话发消息再切回有效模型，用户消息不丢失且 0 触及官方付费线', async () => {
    const goWithGlm = {
      apiKeyEnv: 'A10_FIXTURE_GO',
      api: 'openai-completions' as const,
      baseURL: 'https://opencode.ai/inference/go/openai/v1',
      models: [
        { id: GO_MODEL, contextWindow: 1_000_000, maxTokens: 65_536 },
        { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 202_752, maxTokens: 32_768, reasoningEfforts: { low: 'low', high: 'high' } },
      ],
    }

    const host = await hostFixture(
      call => textReply(call.body.model, 'ok-reply'),
      { providers: { 'opencode-go': goWithGlm as never }, mutable: true },
    )
    closers.push(() => host.close())

    const plugin = await host.ctx.plugin(Flash)
    closers.push(() => plugin.dispose())

    const sid = SessionId('inv09-multimodel-no-drop')
    const first = await host.ctx.agents.create({
      sessionId: sid,
      meta: { cwd: host.home },
      agentOptions: { provider: LIVE_PROVIDER, model: LIVE_MODEL },
    })
    installModelSelection(first.agent.ctx)

    const invoke = await openOwnerRpc(host, sid)
    await invoke({ kind: 'setModel', id: 'glm-5.3', on: true })
    first.agent.model.select({ provider: LIVE_PROVIDER, model: 'glm-5.3' } as never)
    await followup(first.agent, 'turn-one-on-glm')
    expect(host.requests.map(r => r.body.model)).toEqual(['glm-5.3'])

    // 取消勾选 glm-5.3 并重开会话，在未勾选状态下发送新消息，再切回 flash-1214
    await invoke({ kind: 'setModel', id: 'glm-5.3', on: false })
    await first.dispose()

    const resumed = await host.ctx.agents.resume({ resumeSessionId: sid })
    closers.push(() => resumed.dispose())
    await followup(resumed.agent, 'must-never-be-lost-message')
    expect(host.requests).toHaveLength(1)

    resumed.agent.model.select({ provider: LIVE_PROVIDER, model: LIVE_MODEL } as never)
    await followup(resumed.agent, 'turn-three-recovered')

    const lastPayload = JSON.stringify(host.requests.at(-1)!.body.messages)
    expect(lastPayload, '未勾选模型被拒后切回有效模型，之前用户输入的消息绝不能丢失').toContain('must-never-be-lost-message')
    expect(host.fetched.filter(u => u.includes('api.deepseek.com'))).toEqual([])
  })
})
