/** K02 independent audit, part 1: a hand-written alias route (`opencode-go-2`)
 * beside the original `opencode-go` route, driven through the real rc.2
 * dsh-llm-pi-ai plugin (byte-identical to E:/APP/DeepSeek Harness, checked by
 * diff) and its per-request credential seam. Requests leave through real fetch
 * to a loopback HTTP server; the opencode.ai host is rewritten to it and every
 * other destination is refused, so nothing can reach the network. */
import { appendFileSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import * as HostConnection from '@deepseek-ai/dsh-client-connection'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'

const GO_MODEL = 'deepseek-v4.1-flash'
const KEY_1 = 'k02-offline-account-one'
const KEY_2 = 'k02-offline-account-two'

type Hit = { method: string; path: string; auth: string | null; model?: string }
const sse = (model: string) => ['data: ' + JSON.stringify({
  id: 'k02', object: 'chat.completion.chunk', created: 1, model,
  choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }],
}), 'data: ' + JSON.stringify({
  id: 'k02', object: 'chat.completion.chunk', created: 1, model,
  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
}), 'data: [DONE]', ''].join('\n\n')

const EVIDENCE = join(process.cwd(), '..', 'tmp', '0216', 'k02')
const note = (...parts: unknown[]) => { mkdirSync(EVIDENCE, { recursive: true }); appendFileSync(join(EVIDENCE, 'alias-route.evidence.txt'), parts.map(String).join(' ') + '\n') }
const closers: (() => Promise<void>)[] = []
afterEach(async () => { while (closers.length) await closers.pop()!() })

async function fixture(providers: Record<string, PiAi.PiAiProviderProfile>, keys: Record<string, string>) {
  const hits: Hit[] = []
  const gate: { hold?: Promise<void>; reached?: () => void } = {}
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = raw ? JSON.parse(raw) as { model?: string } : {}
    hits.push({ method: req.method!, path: req.url!, auth: req.headers.authorization ?? null, model: body.model })
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: GO_MODEL }] }))
      return
    }
    gate.reached?.()
    if (gate.hold) await gate.hold
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sse(body.model ?? GO_MODEL))
  })
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
  const port = (server.address() as AddressInfo).port
  const refused: string[] = []
  const realFetch = globalThis.fetch
  const home = await mkdtemp(join(tmpdir(), 'dsh-k02-'))
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  // An ambient key that must never be picked up by either route.
  vi.stubEnv('OPENCODE_API_KEY', 'k02-ambient-must-not-be-used')
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    const url = new URL(req.url)
    if (url.hostname !== 'opencode.ai') {
      refused.push(req.url)
      throw new Error('k02 offline: refused ' + url.host)
    }
    const body = req.method === 'GET' ? undefined : await req.text()
    return realFetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`,
      { method: req.method, headers: req.headers, body, signal: req.signal })
  })
  const credentials = new Map(Object.entries(keys))
  const resolved: string[] = []
  const ctx = new Context()
  closers.push(async () => {
    try { await ctx.fiber.dispose() } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      await new Promise(ok => server.close(ok))
      await rm(home, { recursive: true, force: true })
    }
  })
  ctx.provide('credentials', { resolve: async (name: string) => {
    resolved.push(name)
    const value = credentials.get(name)
    return value === undefined ? undefined : { value }
  } })
  ctx.provide('settings', { describe: () => [{ ns: 'llm-pi-ai', value: { providers } }], configure: () => () => {} })
  await ctx.plugin(JsonlPersistence, { root: join(home, 'sessions'), compression: 'none' })
  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false, persona: '' },
  })
  provideWorkingDirectoryFixture(ctx, home)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(HostConnection, { trustedHosts: [], maxRequestBodyBytes: 1024 * 1024 })
  await ctx.plugin(RemoteAccess)
  await ctx.plugin(TypertGateway)
  await ctx.plugin(PiAi, { providers })

  async function send(provider: string, id: string) {
    const call = await ctx.llm.prepareCall({ provider, model: GO_MODEL, maxTokens: 64 })
    try {
      for await (const chunk of call.stream({ ...call.config, sessionId: SessionId(id),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'k02 offline' }] }] })) {
        if (chunk.type === 'finish') {
          const reason = chunk.reason as { kind: string; error?: { message?: string; code?: string } }
          return { kind: reason.kind, detail: JSON.stringify(reason).slice(0, 600) }
        }
      }
      return { kind: 'no-finish', detail: '' }
    } catch (error) {
      return { kind: 'threw', detail: String((error as Error)?.message ?? error).slice(0, 600) }
    }
  }
  const posts = () => hits.filter(hit => hit.method === 'POST')
  return {
    ctx, hits, posts, refused, resolved, gate, send,
    setKey(ref: string, value?: string) {
      if (value === undefined) credentials.delete(ref)
      else credentials.set(ref, value)
      ctx.emit('credentials/reference-updated', ref as Parameters<typeof ctx.credentials.resolve>[0])
    },
  }
}

// What a user would hand-write: the original catalog route plus a complete alias.
const ORIGINAL = { apiKeyEnv: 'K02_GO_1', models: [{ id: GO_MODEL }] }
const ALIAS = {
  apiKeyEnv: 'K02_GO_2', api: 'openai-completions', baseURL: 'https://opencode.ai/zen/go/v1',
  displayName: 'OpenCode Go', models: [{ id: GO_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
}

it('Q1 alias coexists with the original route and each request carries its own key', async () => {
  const f = await fixture({ 'opencode-go': ORIGINAL, 'opencode-go-2': ALIAS }, { K02_GO_1: KEY_1, K02_GO_2: KEY_2 })
  expect((await f.send('opencode-go', 'k02-a')).kind).toBe('stop')
  expect((await f.send('opencode-go-2', 'k02-b')).kind).toBe('stop')
  expect((await f.send('opencode-go', 'k02-c')).kind).toBe('stop')
  const posts = f.posts()
  note('[K02 Q1] wire', JSON.stringify(posts.map(p => ({ ...p, auth: p.auth?.replace(/k02-offline-account-/, 'acct-') }))))
  expect(posts.map(p => p.auth)).toEqual([`Bearer ${KEY_1}`, `Bearer ${KEY_2}`, `Bearer ${KEY_1}`])
  expect(f.refused).toEqual([])
  expect(posts.every(p => !String(p.auth).includes('ambient'))).toBe(true)
})

it('Q3 a deleted alias key fails loud and never borrows the other account or the ambient key', async () => {
  const f = await fixture({ 'opencode-go': ORIGINAL, 'opencode-go-2': ALIAS }, { K02_GO_1: KEY_1, K02_GO_2: KEY_2 })
  f.setKey('K02_GO_2')
  const result = await f.send('opencode-go-2', 'k02-d')
  note('[K02 Q3 missing key]', result.kind, result.detail)
  expect(result.kind).not.toBe('stop')
  expect(f.posts()).toEqual([])
})

it('Q3 changing the alias key mid-request: in-flight keeps the old key, next request uses the new one', async () => {
  const f = await fixture({ 'opencode-go': ORIGINAL, 'opencode-go-2': ALIAS }, { K02_GO_1: KEY_1, K02_GO_2: KEY_2 })
  let release!: () => void
  f.gate.hold = new Promise(ok => { release = ok })
  const reached = new Promise<void>(ok => { f.gate.reached = ok })
  const inFlight = f.send('opencode-go-2', 'k02-e')
  await reached
  f.setKey('K02_GO_2', 'k02-offline-account-two-rotated')
  release()
  f.gate.hold = undefined
  expect((await inFlight).kind).toBe('stop')
  expect((await f.send('opencode-go-2', 'k02-f')).kind).toBe('stop')
  expect(f.posts().map(p => p.auth)).toEqual([`Bearer ${KEY_2}`, 'Bearer k02-offline-account-two-rotated'])
})

it('Q3 key whitespace: surrounding space/newline is trimmed, inner space is refused before sending', async () => {
  const f = await fixture({ 'opencode-go': ORIGINAL, 'opencode-go-2': ALIAS }, { K02_GO_1: KEY_1, K02_GO_2: `  ${KEY_2}\r\n` })
  expect((await f.send('opencode-go-2', 'k02-g')).kind).toBe('stop')
  f.setKey('K02_GO_2', 'k02 offline two')
  const bad = await f.send('opencode-go-2', 'k02-h')
  note('[K02 Q3 inner space]', bad.kind, bad.detail)
  expect(bad.kind).not.toBe('stop')
  expect(bad.detail).not.toContain('k02 offline two')
  expect(f.posts().map(p => p.auth)).toEqual([`Bearer ${KEY_2}`])
})

it('Q3 copy-pasted alias that keeps the original apiKeyEnv silently bills account one', async () => {
  const f = await fixture({ 'opencode-go': ORIGINAL, 'opencode-go-2': { ...ALIAS, apiKeyEnv: 'K02_GO_1' } },
    { K02_GO_1: KEY_1, K02_GO_2: KEY_2 })
  expect((await f.send('opencode-go-2', 'k02-i')).kind).toBe('stop')
  // Recorded as the hazard it is: nothing in the route marks it as a second account.
  expect(f.posts().map(p => p.auth)).toEqual([`Bearer ${KEY_1}`])
})

it('Q3 alias without apiKeyEnv does not fall back to the ambient OPENCODE_API_KEY', async () => {
  const { apiKeyEnv: _drop, ...keyless } = ALIAS
  const f = await fixture({ 'opencode-go': ORIGINAL, 'opencode-go-2': keyless }, { K02_GO_1: KEY_1 })
  const result = await f.send('opencode-go-2', 'k02-j')
  note('[K02 Q3 keyless alias]', result.kind, result.detail, JSON.stringify(f.posts()))
  expect(f.posts().filter(p => String(p.auth).includes('ambient') || p.auth === `Bearer ${KEY_1}`)).toEqual([])
})

it('Q3 duplicate route key in settings is impossible: a dict keeps only the last profile', () => {
  const merged = JSON.parse('{"opencode-go-2":{"apiKeyEnv":"A"},"opencode-go-2":{"apiKeyEnv":"B"}}') as Record<string, { apiKeyEnv: string }>
  expect(Object.keys(merged)).toEqual(['opencode-go-2'])
  expect(merged['opencode-go-2']!.apiKeyEnv).toBe('B')
})
