/** Shared test rig for connected-tool cache warming: real gateway, real HTTP, stand-in provider. */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createKeepWarmConfig } from '../../../subscription/host-runtime-helpers.ts'
import type { LinesDeps } from '../../../subscription/lines.ts'
import { WARM_EVERY_MS } from '../../../subscription/profiles/cache-life.ts'
import { createRunLog } from '../../../subscription/run-log.ts'
import { createSavings } from '../../../subscription/savings.ts'
import { frame, meter, ownerFixture } from '../0617/owner/fixture.ts'

export const second = 1000, minute = 60 * second, GO = WARM_EVERY_MS.go!
export const FAKE_CLOCK = { now: Date.UTC(2026, 11, 28, 12), toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] } satisfies Parameters<typeof vi.useFakeTimers>[0]

export const rest = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise(resolve => { setImmediate(resolve) }) }
export async function pass(ms: number, step = 15 * second) {
  for (let gone = 0; gone < ms; gone += step) { vi.advanceTimersByTime(Math.min(step, ms - gone)); await rest() }
}

/** Explicit `null` omits `completion_tokens` (unlike a default parameter, which silently restores `1`). */
export const usageFrame = (input: number, cached?: number, output: number | null = 1) => 'data: ' + JSON.stringify({ choices: [],
  usage: { prompt_tokens: input, ...(output !== null && { completion_tokens: output }), total_tokens: input + (output ?? 0),
    ...(cached !== undefined && { prompt_tokens_details: { cached_tokens: cached } }) } }) + '\n\n'
export const usage = (input: number, cached: number) => usageFrame(input, cached, 1)

export type Message = { role: string; content: unknown; tool_calls?: object[]; tool_call_id?: string }
export type Sent = { at: number; ping: boolean; body: string; request: Record<string, any>; acct: string; session?: string; signal: AbortSignal }
export const tools = [{ type: 'function', function: { name: 'read', description: 'Reads a file', parameters: { type: 'object' } } }]
export const shorter = 'You MUST summarize the conversation above into a structured summary for another agent. ' + 'Keep every detail. '.repeat(20)

export const claude = (entry: string, agent?: string, sid = 'a1b2c3d4-0000-4000-8000-000000000001') => ({
  'user-agent': `claude-cli/2.1.358 (external, ${entry})`, ...(sid && { 'x-claude-code-session-id': sid }), ...(agent && { 'x-claude-code-agent-id': agent }),
})
export const codex = (facts: object, program = 'codex-tui') => ({
  'user-agent': program + '/0.180.0 (Linux; x86_64)', 'thread-id': '01890000-0000-7000-8000-000000000001',
  'x-codex-turn-metadata': JSON.stringify({ request_kind: 'turn', thread_source: 'user', turn_trigger: 'user', ...facts }),
})

export interface RigOptions {
  accounts?: number; limit?: number; tokens?: number; sees?: boolean; on?: boolean
  readSight?: () => Promise<void> | undefined; sharedWarm?: boolean; withSavings?: boolean
}

/** Go accounts behind the gateway. `log` has every request the provider got. */
export async function rig(o: RigOptions = {}) {
  const log: Sent[] = [], settled: { warm: boolean; state: string; read?: number }[] = [], traced: string[] = [], frames: string[] = []
  const state = {
    on: o.on ?? true, tokens: o.tokens ?? 40_000, lost: false,
    cached: undefined as number | null | undefined, output: 1 as number | null,
    cutAfterUsage: false, yieldAfterUsage: false, refusePictureOnce: false,
    hold: undefined as Promise<void> | undefined, finish: 'stop', refuse: undefined as object | undefined,
    wait: undefined as Promise<void> | undefined, slow: undefined as Promise<void> | undefined,
    slowByText: new Map<string, Promise<void>>(),
  }
  const sees = new Set<string>()
  let savings: ReturnType<typeof createSavings> | undefined, runLog: ReturnType<typeof createRunLog> | undefined
  const f = await ownerFixture({ off: true, limit: o.limit ?? 2, sees,
    onSettlement: (route, group, result, warm, step, sentWith) => {
      settled.push({ warm, state: result.state, read: result.usage?.cacheReadTokens })
      savings?.settle(route, group, result, warm, step, sentWith)
    },
    checks: Object.fromEntries(['go', 'go2', 'go3'].map(id => [id, async ep => ({ ...target(ep), account: ep.id, ...f.meters[ep.id]!, checkedAt: Date.now(),
      windows: f.meters[ep.id]!.windows!.map(w => ({ ...w, resetsAt: new Date(Date.now() + 5 * 60 * minute).toISOString() })) })])) as Record<string, NonNullable<LinesDeps['check']>>,
    transport: async function* (request, binding, admit, signal) {
      const ping = request.max_tokens === 1
      if (ping) await state.wait
      if (signal.aborted || !admit()) throw Object.assign(Error('UNAVAILABLE'), { status: 503 })
      const body = JSON.stringify(request)
      log.push({ at: Date.now(), ping, body, request: JSON.parse(body), acct: binding.ep.id, session: binding.sessionHeader, signal })
      if (!ping && state.refusePictureOnce && body.includes('image_url')) {
        state.refusePictureOnce = false
        throw Object.assign(Error('INVALID_IMAGE'), { status: 400, code: 'UNSUPPORTED_MEDIA', refused: true, image: true })
      }
      if (ping && state.refuse) throw Object.assign(Error('REFUSED'), { refused: true, ...state.refuse })
      if (ping && state.cutAfterUsage) {
        const u = usage(state.tokens, state.tokens - 270)
        frames.push(u)
        yield Buffer.from(frame({ content: 'ok' }) + u)
        throw Error('STREAM_CUT')
      }
      if (ping && state.yieldAfterUsage) {
        const u = usage(state.tokens, state.tokens - 270)
        frames.push(u)
        yield Buffer.from(frame({ content: 'ok' }) + u)
        await Promise.race([state.hold ?? new Promise<void>(() => {}), new Promise<void>(resolve => { signal.addEventListener('abort', () => { resolve() }) })])
        signal.throwIfAborted()
      }
      if (ping && state.hold) await Promise.race([state.hold, new Promise<void>(resolve => { signal.addEventListener('abort', () => { resolve() }) })])
      signal.throwIfAborted()
      const gate = !ping ? [...state.slowByText.entries()].find(([k]) => body.includes(k))?.[1] : undefined
      if (gate) {
        yield Buffer.from(frame({ content: '.' }))
        await Promise.race([gate, new Promise<void>(resolve => { signal.addEventListener('abort', () => { resolve() }) })])
        signal.throwIfAborted()
      }
      if (state.slow && !ping) {
        let over = false
        void state.slow.then(() => { over = true })
        while (!over) { yield Buffer.from(frame({ content: '.' })); await new Promise(resolve => { setTimeout(resolve, 10 * second) }) }
      }
      yield Buffer.from(state.finish === 'stop' || ping ? frame({ content: 'ok' }) + frame({}, ping ? 'length' : 'stop')
        : frame({ tool_calls: [{ index: 0, id: 'call_' + log.length, type: 'function', function: { name: 'read', arguments: '{}' } }] }) + frame({}, 'tool_calls'))
      const cached = !ping ? 0 : state.cached === null ? undefined : state.cached !== undefined ? state.cached : state.lost ? 0 : state.tokens - 270
      const u = usageFrame(state.tokens, cached, ping ? state.output : 1)
      if (ping) frames.push(u)
      yield Buffer.from(u + 'data: [DONE]\n\n')
    } })
  const target = (ep: Parameters<typeof f.deps.profileOf>[0]) => { const { ref, ...t } = f.deps.profileOf(ep).target; return { ...t, provider: ref } }
  const warmDir = join(f.root, 'state-v2')
  mkdirSync(warmDir, { recursive: true })
  const warmCfg = o.sharedWarm ? createKeepWarmConfig(f.root, warmDir) : undefined
  if (warmCfg) warmCfg.saveKeepWarm(state.on)
  if (o.withSavings) {
    savings = createSavings(f.root, undefined, () => f.lines.usageAccounts())
    await savings.ready
    runLog = createRunLog({ dir: join(f.root, 'logs'), now: () => Date.now() })
  }
  Object.assign(f.deps, {
    keepWarm: () => state.on && (warmCfg ? warmCfg.readKeepWarmState().on !== false : true),
    ...(warmCfg && { keepWarmFiles: [warmCfg.keepWarmFile, warmCfg.keepWarmOffFile], keepWarmOffEpoch: () => warmCfg.readKeepWarmState().offEpoch }),
    ...(o.readSight && { readSight: o.readSight }),
    traceWarm: (chat: string) => runLog
      ? runLog.request({ session: chat, who: 'tool', aux: true, warm: true })
      : { leased() { traced.push('leased ' + /question|agent/.test(chat)) }, admitted() {}, finished(r: { state: string }) { traced.push(r.state) }, failed() {} },
  })
  const plan = f.lines.endpointPlan(), go = plan.endpoints.find(e => e.id === 'go')!
  for (const e of plan.endpoints) if (e !== go) e.enabled = false
  for (let n = 2; n <= (o.accounts ?? 1); n++) {
    const id = 'go' + n
    f.profiles[id] = { ...f.profiles.go!, apiKeyEnv: 'TEST_' + id }
    f.meters[id] = meter()
    plan.groups.push({ ...plan.groups.find(g => g.id === go.group)!, id })
    plan.endpoints.push({ ...go, id, group: id, providerRef: 'test-' + id })
  }
  f.lines.save(plan)
  if (o.sees) for (const e of plan.endpoints) sees.add(e.id)
  const { port } = await f.command({ kind: 'setGatewayEnabled', enabled: true })
  for (const e of plan.endpoints) if (e.enabled) await f.lines.verify(e.id)
  await f.command({ kind: 'setGatewayMeteredPools', allow: true })
  const issued = await f.issue('pi', 'openai-chat')
  type Ask = { headers?: Record<string, string>; token?: string; tools?: object[]; signal?: AbortSignal; model?: string }
  const send = async (messages: Message[], { headers = {}, token = issued.token, tools: set = tools, signal }: Ask = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', signal,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ model: f.model, ...(set.length && { tools: set }), messages }) })
    return { status: response.status, text: await response.text() }
  }
  /** One window of a tool. Each `ask` sends the whole chat again, as the tools do. */
  const chat = (name: string, more: Ask = {}) => {
    const messages: Message[] = [{ role: 'system', content: 'You are a coding agent' }]
    const baseHeaders = { 'user-agent': 'claude-cli/2.1.358 (external, cli)', ...(name && { 'x-claude-code-session-id': name }) }
    return { messages, async ask(content: unknown, extra: Ask = {}) {
      messages.push({ role: 'user', content })
      const { status } = await send(messages, { headers: baseHeaders, ...more, ...extra })
      messages.push({ role: 'assistant', content: 'ok' })
      return status
    } }
  }
  const person = async (name: string, more: Ask = {}) => {
    const c = chat(name, more)
    expect(await c.ask('first question')).toBe(200)
    await pass(30 * second)
    expect(await c.ask('second question')).toBe(200)
    return c
  }
  const pings = () => log.filter(s => s.ping)
  const status = () => f.owner.addWarmth({ on: true, measured: true, sessions: 0, maxSessions: 64, minContextTokens: 4000, maxIdleMs: 1, warms: 0 })
  const close = async () => { await runLog?.dispose(); savings?.dispose(); await f.close() }
  return { f, log, settled, traced, frames, state, send, chat, person, pings, status, issued, warmDir, savings, runLog, close,
    since: (s: Sent) => Math.round((s.at - log.findLast(x => !x.ping)!.at) / minute) }
}

export type Rig = Awaited<ReturnType<typeof rig>>
export const using = (name: string, o: RigOptions, body: (r: Rig) => Promise<void>) =>
  it(name, async () => { const r = await rig(o); try { await body(r) } finally { await r.close() } }, 60_000)
