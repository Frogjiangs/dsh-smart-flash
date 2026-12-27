import { unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, markAgentLoopRequest, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, expect, it, vi } from 'vitest'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { ownerRpc } from '../channels/owner-rpc.ts'
import { until } from '../clock.ts'
import { GO_MODEL, hostFixture, textReply } from './host-fixture.ts'

const cc = 'command-code', origin = 'https://api.commandcode.ai', baseURL = origin + '/provider/v1'
const pair = ['go', 'ollama']
let host: Awaited<ReturnType<typeof hostFixture>>, client: Context
afterEach(async () => {
  try { await client?.fiber.dispose(); await host?.close() } finally { vi.useRealTimers() }
})

// Register a real third subscription through the panel. Only the host profile, balances and HTTP replies are fake.
async function open({ spent = false, busy = false } = {}) {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 22, 20), toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
  const admitted: string[] = [], posts: string[] = []
  let refusals = 0
  const back = new Date(Date.now() + 3_600_000).toISOString()
  host = await hostFixture(async ({ body }, index) => {
    posts.push(body.model === GO_MODEL ? 'go' : 'ollama')
    if (busy && index < 2) await new Promise<void>(resolve => setTimeout(resolve, 10_000))
    if (refusals > 0) {
      refusals--
      return Response.json({ error: { message: 'rate limit exceeded' } }, { status: 429, headers: { 'retry-after': '10' } })
    }
    return textReply(body.model)
  }, {
    providers: { [cc]: { api: 'openai-completions', baseURL, apiKeyEnv: 'FIXTURE_COMMAND', models: [{ id: 'deepseek/deepseek-v4.1-flash' }] } } as never,
    credentials: { FIXTURE_COMMAND: 'offline-command' },
    goUsage: () => Response.json({ usage: {
      rolling: { percent: spent ? 100 : 0, status: spent ? 'rate-limited' : 'ok', resetsAt: back },
      weekly: { percent: 0, status: 'ok', resetsAt: back }, monthly: { percent: 90, status: 'ok', resetsAt: back },
    } }),
    ollamaBalance: () => Response.json({ included: { balance_usd: spent ? 0 : 10, allowance_usd: 100 } }),
  })
  const offline = fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.method === 'GET' && req.url === origin + '/alpha/billing/credits') return Response.json({ credits: { monthlyCredits: 98 } })
    if (req.method === 'GET' && req.url === origin + '/alpha/billing/subscriptions') return Response.json({ subscriptions: [{ status: 'active', currentPeriodEnd: back }] })
    if (req.method === 'GET' && req.url === origin + '/alpha/usage/summary') return Response.json({ totalCost: 2 })
    if (req.method !== 'POST' || req.url !== baseURL + '/chat/completions') return offline(req)
    posts.push(cc)
    return textReply((await req.json() as { model: string }).model)
  })
  await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
  const service = host.ctx.get('smartFlashSubscriptions')!
  await host.create('owner')
  client = new Context()
  const ask = await ownerRpc(host, client, 'owner')
  const added = await ask({ kind: 'changePlan', change: { addProvider: cc } })
  if (busy) for (const route of pair) {
    const groupId = added.accounts.find(a => a.route === route)!.group
    await ask({ kind: 'setLimitMode', groupId, mode: 'fixed', limit: 1 })
  }
  const view = await ask({ kind: 'refresh' })
  expect(view.channels?.find(c => c.id === cc)).toMatchObject({ billing: 'subscription', enabled: true, quota: cc })
  expect(view.meters[cc]).toMatchObject({ eligible: true, includedUsd: 98 })
  for (const route of pair) expect(view.meters[route]?.eligible).toBe(!spent)
  const project = (id: string) => service.project!(id)
  expect(project('').subscriptionRoutes).toContain(cc)
  const file = join(host.home, 'state', 'smart-flash-subscriptions', 'work-routes.json')
  function limit() {
    writeFileSync(file, JSON.stringify(pair))
    expect(project('').subscriptionRoutes).toEqual(pair)
    expect(project('').accounts?.find(a => a.route === cc)).toMatchObject({ usable: false })
    expect(project('').meters).not.toHaveProperty(cc)
  }
  function start(id: string, marked = false) {
    const unwatch = service.observeDispatch!(id, route => admitted.push(route), { subscriptionOnly: marked })
    const abort = new AbortController()
    const message = createUserMessage({ source: { kind: id === 'owner' ? 'user' : 'agent-message' } as never,
      content: [{ type: 'text', text: 'offline' }] })
    const request = { provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId(id), messages: [message], signal: abort.signal } as GenerateOptions
    markAgentLoopRequest(request)
    let end: string | undefined
    const done = (async () => {
      for await (const chunk of host.ctx.llm.stream(request)) if (chunk.type === 'finish') end = chunk.reason.kind
      return end
    })().finally(unwatch)
    return { done, abort, finished: () => end !== undefined }
  }
  async function send(id: string, marked = false) {
    const job = start(id, marked)
    if (!await until(job.finished, 180_000)) job.abort.abort()
    return job.done
  }
  function check(expected: string[]) {
    expect(admitted).toEqual(expected)
    expect(posts).toEqual(expected)
    expect(host.prepared.map(r => r.provider)).toEqual(expected.map(r => r === 'go' ? 'opencode-go' : r === 'ollama' ? 'ollama-cloud' : cc))
  }
  return { service, project, start, send, limit, file, check, posts, refuseTwice: () => { refusals = 2 } }
}

it('两家额度用完时，临时文件挡住已有 Command Code 历史的 T3，个人仍能发，删除后原 T3 再次可用', async () => {
  const w = await open({ spent: true }), id = 't3-existing'
  await host.create(id)
  w.service.pick('owner', cc, 'user')
  const plan = structuredClone(w.service.view('owner').endpointPlan)
  expect(await w.send(id)).toBe('stop')
  w.check([cc])
  w.limit()
  expect(await w.send(id)).toBe('error')
  w.check([cc])
  expect(await w.send('owner')).toBe('stop')
  w.check([cc, cc])
  unlinkSync(w.file)
  expect(w.project(id).subscriptionRoutes).toContain(cc)
  expect(await w.send(id)).toBe('stop')
  w.check([cc, cc, cc])
  expect(w.service.view('owner')).toMatchObject({ pick: cc, endpointPlan: plan })
  expect(host.mutations).toEqual([])
})

it.each(['t3-prefix', 'observer-only'])('%s 仅许 Go 和 Ollama，两家连续 429，等到恢复也只重试这两家', async id => {
  const w = await open()
  await host.create(id)
  w.limit()
  w.refuseTwice()
  const start = Date.now()
  expect(await w.send(id, id === 'observer-only')).toBe('stop')
  expect(w.posts.slice(0, 2).sort()).toEqual(pair)
  expect(w.posts).toHaveLength(3)
  expect(pair).toContain(w.posts[2])
  w.check(w.posts)
  expect(Date.now() - start).toBeGreaterThanOrEqual(10_000)
  expect(w.project(id).lastReceipt).toMatchObject({ state: 'ok', route: w.posts[2] })
})

it('首批占满 Go 和 Ollama，下一笔 T3 等到空位，Command Code 在线也不借用', async () => {
  const w = await open({ busy: true }), id = 't3-queued'
  await host.create('t3-1')
  await host.create(id)
  w.service.pick('t3-1', 'go', 't3')
  w.service.pick('owner', 'ollama', 'user')
  w.limit()
  // One seat stays reserved for a person. Let the person take it after the first T3 starts.
  const first = [w.start('t3-1')]
  expect(await until(() => w.posts.length === 1, 2_000)).toBe(true)
  first.push(w.start('owner'))
  expect(await until(() => w.posts.length === 2, 2_000)).toBe(true)
  expect(w.posts.slice().sort()).toEqual(pair)
  const queued = w.start(id)
  expect(await until(() => w.project(id).waiting?.reason === 'capacity', 2_000)).toBe(true)
  expect(w.service.view('owner').accounts.find(a => a.route === cc)).toMatchObject({ usable: true, inFlight: 0 })
  w.check(w.posts)
  expect(await until(() => queued.finished() && first.every(j => j.finished()), 20_000)).toBe(true)
  expect(await Promise.all([...first, queued].map(j => j.done))).toEqual(['stop', 'stop', 'stop'])
  expect(w.posts).toHaveLength(3)
  expect(pair).toContain(w.posts[2])
  w.check(w.posts)
  expect(w.project(id).lastReceipt).toMatchObject({ state: 'ok', route: w.posts[2] })
})

