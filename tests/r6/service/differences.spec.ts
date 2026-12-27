import { Context } from '@deepseek-ai/cordis'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { request } from '../../../src/client/remote.ts'
import * as Flash from '../../../subscription/index.ts'
import { checkHostApis, createDifferences, describeShape } from '../../../subscription/differences.ts'
import { LIVE_PROVIDER, type DifferenceItem, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import { chatReply, followup, hostFixture, textReply } from './host-fixture.ts'

async function panelOf(fx: Awaited<ReturnType<typeof hostFixture>>, id: string) {
  const client = new Context()
  const conn = fx.ctx.get('connection')!
  const api = conn.createSharedFetchHandler('/api')
  await client.plugin(TypertRegistry)
  await client.plugin((ctx: Context) => installConnection(ctx, {
    interactions: 'none', location: { hostname: '127.0.0.1' },
    transport: { fetch: async (input, init) => api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), conn.browserPeer), openStream: async function* () {} },
  }))
  await client.plugin(clientGateway)
  const panel = client.plugin({ inject: ['remote'], apply() {} })
  await panel
  return {
    send: (cmd: LiveCommand = { kind: 'read' }) => request(panel.ctx, id, cmd) as Promise<LiveView>,
    close: () => client.fiber.dispose(),
  }
}

const temps: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sf-diff-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('subscription/differences.ts · 核心记录、脱敏、阈值、上限与升级清空', () => {
  it('merges by fingerprint, alerts at 3 for error/schema and 1 for host_api_changed, and keeps seen state', () => {
    const dir = tempDir()
    const file = join(dir, 'differences.json')
    let now = Date.UTC(2026, 11, 17, 1, 0, 0)
    const book = createDifferences({ file, pluginVersion: '0.2.25', dshVersion: '0.3.0-rc.2', now: () => now })

    book.note('unknown_error', 'go', 'known HTTP status', 'HTTP_451')
    now += 60_000
    book.note('unknown_error', 'go', 'known HTTP status', 'HTTP_451')
    expect(book.unread()).toHaveLength(0)
    expect(book.list()).toHaveLength(1)
    expect(book.list()[0]!.count).toBe(2)

    now += 60_000
    book.note('unknown_error', 'go', 'known HTTP status', 'HTTP_451')
    expect(book.unread()).toHaveLength(1)
    const item = book.unread()[0]!
    expect(item.count).toBe(3)
    expect(item.firstSeenAt).toBe('2026-12-17T01:00:00.000Z')
    expect(item.lastSeenAt).toBe('2026-12-17T01:02:00.000Z')
    expect(item.pluginVersion).toBe('0.2.25')
    expect(item.dshVersion).toBe('0.3.0-rc.2')
    expect(item.status).toBe('unread')

    // Marking seen clears unread and stays seen even if the same difference happens again in this version.
    book.markSeen([item.fingerprint])
    expect(book.unread()).toHaveLength(0)
    now += 60_000
    book.note('unknown_error', 'go', 'known HTTP status', 'HTTP_451')
    expect(book.unread()).toHaveLength(0)
    expect(book.list()[0]!.count).toBe(4)
    expect(book.list()[0]!.status).toBe('seen')

    // host_api_changed alerts on the very first hit.
    book.note('host_api_changed', 'dsh', 'ctx.llm.prepareCall function', 'missing (undefined)')
    expect(book.unread()).toHaveLength(1)
    expect(book.unread()[0]!.kind).toBe('host_api_changed')
    expect(book.unread()[0]!.count).toBe(1)

    // Atomic JSON file contains persisted state readable by T3.
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { schemaVersion: number; pluginVersion: string; items: DifferenceItem[] }
    expect(saved.schemaVersion).toBe(1)
    expect(saved.pluginVersion).toBe('0.2.25')
    expect(saved.items).toHaveLength(2)
  })

  it('ignores already-handled errors (429, 503, quota, auth, network, abort)', () => {
    const file = join(tempDir(), 'differences.json')
    const book = createDifferences({ file, pluginVersion: '0.2.25', dshVersion: '0.3.0-rc.2' })
    const handled = [
      'HTTP_401', 'HTTP_402', 'HTTP_403', 'HTTP_408', 'HTTP_429', 'HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_504',
      'RATE_LIMITED', 'RATE_LIMIT', 'QUOTA_EXCEEDED', 'INSUFFICIENT_BALANCE', 'INVALID_CREDENTIAL',
      'NOT_CONFIGURED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'TIMEOUT', 'ABORTED', 'NETWORK',
    ]
    for (const code of handled) {
      for (let i = 0; i < 4; i++) book.note('unknown_error', 'go', 'known error', code)
    }
    expect(book.list()).toHaveLength(0)
    expect(book.unread()).toHaveLength(0)
  })

  it('clears persisted differences when plugin version upgrades and caps at 20 items', () => {
    const file = join(tempDir(), 'differences.json')
    let now = Date.UTC(2026, 11, 17, 2, 0, 0)
    const v1 = createDifferences({ file, pluginVersion: '0.2.25', dshVersion: '0.3.0-rc.2', now: () => now })
    for (let i = 0; i < 25; i++) {
      now += 1000
      v1.note('unknown_error', 'go', 'known HTTP', `HTTP_${600 + i}`)
    }
    expect(v1.list()).toHaveLength(20)
    const onDisk = JSON.parse(readFileSync(file, 'utf8')) as { items: DifferenceItem[] }
    expect(onDisk.items).toHaveLength(20)

    // Upgrading pluginVersion clears old differences both in memory and on disk.
    const v2 = createDifferences({ file, pluginVersion: '0.2.26', dshVersion: '0.3.0-rc.2', now: () => now })
    expect(v2.list()).toHaveLength(0)
    expect(v2.unread()).toHaveLength(0)
    const cleared = JSON.parse(readFileSync(file, 'utf8')) as { pluginVersion: string; items: DifferenceItem[] }
    expect(cleared.pluginVersion).toBe('0.2.26')
    expect(cleared.items).toHaveLength(0)
  })

  it('strictly records only field names and types and strips secrets, URLs, paths and account names', () => {
    const shape = describeShape({
      data: { secretPrompt: 'my private chat', apiKey: 'sk-' + '1234567890abcdef123456', count: 42 },
      window_reset: '2026-12-17T08:00:00Z',
      items: [{ id: 'secret-id', ok: true }],
    })
    expect(shape).toContain('data')
    expect(shape).toContain('window_reset:string')
    expect(shape).not.toContain('my private chat')
    expect(shape).not.toContain('sk-1234567890')
    expect(shape).not.toContain('secret-id')
    expect(shape).not.toContain('42')

    const file = join(tempDir(), 'differences.json')
    const book = createDifferences({ file, pluginVersion: '0.2.25', dshVersion: '0.3.0-rc.2' })
    book.note(
      'schema_changed',
      'my-secret-account@company.com',
      'GET https://secret.example.com/v1/usage Bearer sk-' + 'live-secret1234567890',
      'failed at C:\\Users\\Alice\\secret\\file.ts and /home/bob/key.txt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig',
    )
    const raw = readFileSync(file, 'utf8')
    expect(raw).not.toContain('company.com')
    expect(raw).not.toContain('secret.example.com')
    expect(raw).not.toContain('sk-live-secret')
    expect(raw).not.toContain('Alice')
    expect(raw).not.toContain('/home/bob')
    expect(raw).not.toContain('eyJhbGci')
    expect(book.list()[0]!.line).toBe('unknown')
  })

  it('detects missing required DSH Host APIs via checkHostApis', () => {
    const file = join(tempDir(), 'differences.json')
    const book = createDifferences({ file, pluginVersion: '0.2.25', dshVersion: '0.3.0-rc.2' })
    checkHostApis({ llm: { registerAdapter: () => {} }, settings: {}, credentials: {}, sessions: {}, on: () => {} }, book.note)
    const alerts = book.unread()
    expect(alerts.some(a => a.kind === 'host_api_changed' && a.expected.includes('ctx.llm.prepareCall'))).toBe(true)
    expect(alerts.some(a => a.kind === 'host_api_changed' && a.expected.includes('ctx.settings.describe'))).toBe(true)
  })

  it('recovers cleanly if existing differences.json is corrupt', () => {
    const file = join(tempDir(), 'differences.json')
    writeFileSync(file, '{not valid json', 'utf8')
    const book = createDifferences({ file, pluginVersion: '0.2.25', dshVersion: '0.3.0-rc.2' })
    expect(book.list()).toEqual([])
    book.note('host_api_changed', 'dsh', 'ctx.sessions.get', 'missing')
    expect(book.unread()).toHaveLength(1)
  })

  it('B2 anti-regression: strict whitelist folds evasive paths, prefixed keys/JWTs, high-entropy tokens and secret line names to [redacted]', () => {
    const file = join(tempDir(), 'differences.json')
    const book = createDifferences({ file, pluginVersion: '0.2.26', dshVersion: '0.3.0' })
    const samples = [
      { payload: 'open D:\\work\\secret-project\\api-keys.env failed', leak: 'secret-project' },
      { payload: 'read C:\\Projects\\client-x\\private.pem err', leak: 'client-x' },
      { payload: 'mount \\\\corp-nas\\finance\\payroll-2026.xlsx err', leak: 'payroll-2026.xlsx' },
      { payload: 'stat /opt/company/prod-secret.key denied', leak: 'prod-secret.key' },
      { payload: 'read /root/.netrc denied', leak: '.netrc' },
      { payload: 'err C:\\Users\\Alice Smith\\Documents\\tax-2026.pdf', leak: 'tax-2026.pdf' },
      { payload: 'err C:\\Program Files\\Private App\\credentials.ini', leak: 'credentials.ini' },
      { payload: 'bad key_sk-9988776655443322', leak: '9988776655443322' },
      { payload: 'bad sk-proj-abc12345.DotSecret99/SlashPart', leak: 'DotSecret99' },
      { payload: 'bad jwt_eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyOTkifQ.SigValue123456', leak: 'eyJhbGciOiJIUzI1NiJ9' },
      { payload: 'TOKEN_9F86D081884C7D659A2FEAA0', leak: '9F86D081884C7D659A2FEAA0' },
      { payload: 'aB3dE5fG7hI9jK1lM3nO5pQ', leak: 'aB3dE5fG7hI9jK1lM3nO5pQ' },
    ]
    for (const s of samples) {
      for (let i = 0; i < 3; i++) book.note('unknown_error', 'sk-' + 'live-9876543210abcd', 'known error code', s.payload)
    }
    const raw = readFileSync(file, 'utf8')
    expect(raw).not.toContain('sk-' + 'live-9876543210abcd')
    for (const s of samples) expect(raw).not.toContain(s.leak)
    expect(book.unread().every(i => i.line === 'unknown' && i.observed === '[redacted]')).toBe(true)
  })

  it('B3 anti-regression: folds free Chinese/English chat prose to [opaque] while keeping controlled codes and type skeletons', () => {
    const file = join(tempDir(), 'differences.json')
    const book = createDifferences({ file, pluginVersion: '0.2.26', dshVersion: '0.3.0' })
    const zh = '请帮我把昨天医院检查报告发给张三，诊断结果是冠状动脉轻度狭窄，家庭住址在北京市海淀区中关村大街88号'
    const en = 'Confidential board memo: Acme Corp will acquire Beta Labs for $420M next Tuesday before market open'
    for (let i = 0; i < 3; i++) {
      book.note('unknown_error', 'go', 'known error code', `upstream echoed: ${zh}`)
      book.note('unknown_error', 'ollama', 'known error code', `upstream echoed: ${en}`)
      book.note('unknown_error', 'go', 'known error code', 'unknown_field')
      book.note('schema_changed', 'go', 'HTTP 200', 'HTTP 429')
    }
    const raw = readFileSync(file, 'utf8')
    for (const needle of ['医院检查报告', '冠状动脉', '中关村大街88号', 'Confidential', 'Acme Corp', 'Beta Labs']) {
      expect(raw).not.toContain(needle)
    }
    expect(book.unread().some(i => i.observed === '[opaque]')).toBe(true)
    expect(book.unread().some(i => i.observed === 'unknown_field')).toBe(true)
    expect(book.unread().some(i => i.observed === 'HTTP 429')).toBe(true)
  })

  it('B4 anti-regression: describeShape scans raw JSON keys before identifier whitelist and never strips delimiters first', () => {
    const file = join(tempDir(), 'differences.json')
    const book = createDifferences({ file, pluginVersion: '0.2.26', dshVersion: '0.3.0' })
    const malicious: Array<[Record<string, unknown>, string]> = [
      [{ 'Bearer sk-' + 'live-9876543210abcd': 1 }, '9876543210abcd'],
      [{ 'user_sk-prod-1122334455': 'x' }, '1122334455'],
      [{ 'alice@secret-corp.example': true }, 'secret-corp.example'],
      [{ 'C:\\Users\\Alice\\wallet.dat': 0 }, 'wallet.dat'],
      [{ 'jwt_eyJhbGciOiJIUzI1NiJ9.eyJzdWI': 1 }, 'eyJhbGciOiJIUzI1NiJ9'],
      [{ 'aB3dE5fG7hI9jK1lM3nO5pQ': 'v' }, 'aB3dE5fG7hI9jK1lM3nO5pQ'],
      [{ '昨天医院检查报告': 'v' }, '医院检查报告'],
    ]
    for (const [obj, leak] of malicious) {
      const shape = describeShape(obj)
      expect(shape).toContain('[redacted]')
      expect(shape).not.toContain(leak)
      for (let i = 0; i < 3; i++) book.note('schema_changed', 'go', 'usage.{rolling,weekly,monthly}', shape)
    }
    const raw = readFileSync(file, 'utf8')
    for (const [, leak] of malicious) expect(raw).not.toContain(leak)
    expect(describeShape({ cacheCreationInputTokens: 100, list: ['secret'], ok: true }))
      .toBe('object{cacheCreationInputTokens:number,list:array(1)[string(len=6)],ok:boolean}')
  })

  it('scrubs pre-existing unsanitized entries loaded from differences.json on startup', () => {
    const file = join(tempDir(), 'differences.json')
    writeFileSync(file, JSON.stringify({
      schemaVersion: 1,
      pluginVersion: '0.2.26',
      dshVersion: '0.3.0',
      items: [{
        fingerprint: 'dirty:fp',
        kind: 'unknown_error',
        line: 'go',
        expected: 'known error code',
        observed: 'leaked sk-' + 'live-9876543210abcd 医院检查报告',
        count: 5,
        firstSeenAt: '2026-12-17T01:00:00.000Z',
        lastSeenAt: '2026-12-17T01:00:00.000Z',
        pluginVersion: '0.2.26',
        dshVersion: '0.3.0',
        status: 'unread',
      }],
    }), 'utf8')
    const book = createDifferences({ file, pluginVersion: '0.2.26', dshVersion: '0.3.0' })
    const raw = readFileSync(file, 'utf8')
    expect(raw).not.toContain('9876543210abcd')
    expect(raw).not.toContain('医院检查报告')
    expect(book.unread()[0]!.observed).toBe('[redacted]')
  })

  it('0.3.0: volatile stream lengths stay out of the fingerprint, so one changed shape is one item that reaches 3', () => {
    const file = join(tempDir(), 'differences.json')
    const book = createDifferences({ file, pluginVersion: '0.3.0', dshVersion: '0.3.0' })
    for (const text of ['a', 'abcdef', 'x'.repeat(4_321)]) {
      book.note('schema_changed', 'go', 'known StreamChunk', describeShape({ type: 'mystery-delta', text, parts: [text, text] }))
    }
    expect(book.list()).toHaveLength(1)
    expect(book.list()[0]!.count).toBe(3)
    expect(book.list()[0]!.observed).toContain('len=4321')
    expect(book.list()[0]!.fingerprint).not.toMatch(/len=|array\(\d/)
    expect(book.unread()).toHaveLength(1)
  })
})

describe('Host 接入点 · 真实配额改版 / 未知状态码 / 回答流空响应', () => {
  it('records schema_changed on changed Go quota 200 JSON after 3 reads and clears via markDifferencesSeen', async () => {
    let usageCalls = 0
    const fx = await hostFixture(() => textReply('deepseek-v4.1-flash:1214', 'ok'), {
      goUsage: () => {
        usageCalls++
        return Response.json({
          data: { quota_pct: 12, secret_user: 'alice-private-name' },
          window_reset: '2026-12-17T09:00:00Z',
        })
      },
    })
    let rpc: Awaited<ReturnType<typeof panelOf>> | undefined
    try {
      await fx.ctx.plugin(Flash)
      await fx.create('diff-quota')
      rpc = await panelOf(fx, 'diff-quota')
      // Refresh 3 times to hit the 3-occurrence threshold for quota schema change.
      await rpc.send({ kind: 'refresh' })
      await rpc.send({ kind: 'refresh' })
      let view = await rpc.send({ kind: 'refresh' })
      expect(usageCalls).toBeGreaterThanOrEqual(3)
      expect(view.differences?.length).toBe(1)
      const diff = view.differences![0]!
      expect(diff.kind).toBe('schema_changed')
      expect(diff.line).toBe('go')
      expect(diff.count).toBeGreaterThanOrEqual(3)
      expect(diff.observed).toContain('data')
      expect(diff.observed).toContain('window_reset')
      expect(diff.observed).not.toContain('alice-private-name')

      const raw = readFileSync(join(fx.home, 'state', 'smart-flash-subscriptions', 'differences.json'), 'utf8')
      expect(raw).not.toContain('alice-private-name')
      expect(raw).not.toContain('a10-offline-test-go')

      // Mark seen via RPC clears unread list in view.
      view = await rpc.send({ kind: 'markDifferencesSeen', fingerprints: [diff.fingerprint] })
      expect(view.differences ?? []).toHaveLength(0)
    } finally {
      await rpc?.close()
      await fx.close()
    }
  })

  it('records unknown_error for unseen HTTP 451 on inference after 3 hits while ignoring 429/503', async () => {
    let mode: '429' | '503' | '451' = '429'
    let clock = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const fx = await hostFixture(call => {
      if (call.url.includes('ollama')) return textReply(call.body.model, 'fallback ok')
      if (mode === '429') return new Response('rate limited', { status: 429 })
      if (mode === '503') return new Response('unavailable', { status: 503 })
      return new Response('unavailable for legal reasons: sk-' + 'secret-echo-1234567890', { status: 451 })
    })
    let rpc: Awaited<ReturnType<typeof panelOf>> | undefined
    try {
      await fx.ctx.plugin(Flash)
      const agent = await fx.create('diff-451')
      rpc = await panelOf(fx, 'diff-451')

      // 429 and 503 on Go hand over to Ollama and are handled rules — never recorded.
      for (const m of ['429', '503'] as const) {
        mode = m
        await followup(agent, 'hi-' + m)
        clock += 10 * 60_000
        await rpc.send({ kind: 'refresh' })
      }
      let view = await rpc.send({ kind: 'read' })
      expect(view.differences ?? []).toHaveLength(0)

      // Unseen HTTP 451 x3 on Go triggers unknown_error without leaking body text.
      await rpc.send({ kind: 'pick', value: 'go' })
      mode = '451'
      for (let i = 0; i < 3; i++) {
        await followup(agent, 'hi-451-' + i)
        clock += 10 * 60_000
        await rpc.send({ kind: 'refresh' })
      }
      view = await rpc.send({ kind: 'read' })
      expect(view.differences?.some(d => d.kind === 'unknown_error' && d.line === 'go' && d.observed === 'HTTP_451' && d.count >= 3)).toBe(true)
      const raw = readFileSync(join(fx.home, 'state', 'smart-flash-subscriptions', 'differences.json'), 'utf8')
      expect(raw).not.toContain('sk-secret-echo')
      expect(raw).not.toContain('legal reasons')
    } finally {
      nowSpy.mockRestore()
      await rpc?.close()
      await fx.close()
    }
  })

  it('records schema_changed when HTTP 200 response stream produces EMPTY_RESPONSE 3 times', async () => {
    let clock = Date.now(), turnAttempt = 0
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    // First attempt of each turn returns empty 200; handover succeeds on the other line so every turn finishes cleanly.
    const fx = await hostFixture(call => ++turnAttempt === 1
      ? chatReply(call.body.model, [{ delta: {}, finish: 'stop' }])
      : textReply(call.body.model, 'fallback ok'))
    let rpc: Awaited<ReturnType<typeof panelOf>> | undefined
    try {
      await fx.ctx.plugin(Flash)
      await fx.create('diff-empty')
      rpc = await panelOf(fx, 'diff-empty')
      // 5 alternating turns: one line gets 3 empty 200s (alerts) while the other gets 2 (below threshold 3).
      for (let i = 0; i < 5; i++) {
        turnAttempt = 0
        const a = await fx.create('diff-empty-' + i)
        await followup(a, 'empty-' + i)
        clock += 10 * 60_000
        await rpc.send({ kind: 'refresh' })
      }
      const view = await rpc.send({ kind: 'read' })
      expect(view.differences).toHaveLength(1)
      expect(view.differences![0]!.kind).toBe('schema_changed')
      expect(view.differences![0]!.observed).toBe('EMPTY_RESPONSE')
      expect(view.differences![0]!.count).toBeGreaterThanOrEqual(3)
    } finally {
      nowSpy.mockRestore()
      await rpc?.close()
      await fx.close()
    }
  })

  // A provider may echo a key where its error code belongs: only a plain upper-case word is written down (was atk27-v30 B3d).
  it.each([
    ['SK_LIVE_9F8E7D6C5B4A_3210', 'UNKNOWN_CODE'],
    ['AK_PROD_8A7B6C5D4E3F_9988', 'UNKNOWN_CODE'],
    ['SK_ABCDEF0123456789', 'UNKNOWN_CODE'],
    ['UPSTREAM_SCHEMA_GONE', 'UPSTREAM_SCHEMA_GONE'],
  ])('records a stream failure code %s as %s', async (code, written) => {
    const fx = await hostFixture(call => textReply(call.body.model, 'ok'))
    try {
      await fx.ctx.plugin(Flash)
      const agent = await fx.create('diff-code')
      // The first send reaches the wire and is answered; its stream then ends in a failure with this code and no HTTP status.
      let failed = false
      fx.ctx.on('llm/stream', (options, next) => {
        if (options.provider === LIVE_PROVIDER || failed) return next()
        failed = true
        const src = next()
        return (async function* () {
          for await (const chunk of src) {
            if (chunk.type === 'finish') yield { type: 'finish', reason: { kind: 'error', failure: { code, message: 'upstream said no' } } } as StreamChunk
          }
        })()
      })
      await followup(agent, 'hi')
      expect(failed).toBe(true)
      const raw = readFileSync(join(fx.home, 'state', 'smart-flash-subscriptions', 'differences.json'), 'utf8')
      const { items } = JSON.parse(raw) as { items: DifferenceItem[] }
      expect(items.map(i => [i.kind, i.expected, i.observed])).toEqual([['unknown_error', 'known error code', written]])
      if (written !== code) expect(raw).not.toContain(code)
    } finally {
      await fx.close()
    }
  })
})
