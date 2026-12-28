import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { openGrants } from '../../../subscription/gateway-grants.ts'
import { createSmartFlashOwner } from '../../../subscription/gateway-owner.ts'
import { done, frame, nanoMeter, ownerFixture, peer } from '../0617/owner/fixture.ts'

const reply = Buffer.from(frame({ content: 'ok' }) + done)
const limited = (ms = 3_600_000) => Object.assign(Error('refused'), { status: 429, refused: true, retryMs: ms })
const off = { kind: 'setGatewayEnabled', enabled: false } as const
const status = { kind: 'gatewayStatus' } as const
afterEach(() => { vi.restoreAllMocks() })

it('mentions only the model granted to the asking client, even if a different tool uses the requested model', async () => {
  const f = await ownerFixture()
  try {
    const current = await f.issue('pi', 'openai-chat')
    await f.command(off)
    // A tool connected earlier, whose model is no longer listed.
    const grants = openGrants(join(f.root, 'gateway'))
    const old = grants.create({ harnessId: 'hermes', wire: 'openai-chat', model: 'another-model' }, grants.issuer.issue)
    grants.issuer.close()
    f.deps.port = f.initial.port
    await f.command({ kind: 'setGatewayEnabled', enabled: true })
    for (const [token, own, other] of [[old.token, 'another-model', f.model], [current.token, f.model, 'another-model']] as const) {
      const res = await f.post(token, { model: other })
      expect(res.status).toBe(403)
      const text = await res.text()
      expect(text).toContain(own)
      expect(text).not.toContain(other)
      expect(text).not.toMatch(/nanoPlan|test-go|test-nano|context|too long|quota exceeded|billing/i)
    }
    expect(f.sent).toHaveLength(0)
  } finally { await f.close() }
})

it.each(['same account', 'same account re-added', 'changed key', 'reused id'] as const)('attaches a refusal to its original account after a restart (%s)', async change => {
  let sent = 0
  const f = await ownerFixture({ transport: async function* (_, __, admit) {
    if (!admit()) return
    if (++sent === 1) throw limited()
    yield reply
  } })
  try {
    const { token } = await f.issue('pi', 'openai-chat')
    expect((await f.post(token)).status).toBe(429)
    await f.command(off)
    if (change === 'changed key') {
      f.keys.TEST_nanoPlan = 'offline-replacement'
      f.lines.accountsChanged('TEST_nanoPlan')
      f.lines.invalidateProviders()
    }
    if (change === 'reused id' || change === 'same account re-added') {
      const plan = f.lines.endpointPlan(), ep = plan.endpoints.find(e => e.id === 'nanoPlan')!
      plan.endpoints = plan.endpoints.filter(e => e !== ep)
      plan.groups = plan.groups.filter(g => g.id !== ep.group)
      f.lines.save(plan)
      const next = f.lines.endpointPlan()
      if (change === 'reused id') f.profiles.nanoPlan = { ...f.profiles.nanoPlan!, apiKeyEnv: 'TEST_new' }
      next.groups.push({ id: ep.group, route: ep.route, label: 'Other', limit: 2 })
      next.endpoints.push(change === 'reused id' ? { ...ep, providerRef: 'test-new' } : ep)
      f.lines.save(next)
    }
    await f.lines.verify('nanoPlan')
    const checked = f.lines.gatewayRows().find(r => r.ep.id === 'nanoPlan')!
    if (change === 'reused id') expect(checked.source?.rekeyed).toBeGreaterThan(0)
    f.deps.port = f.initial.port
    await f.command({ kind: 'setGatewayEnabled', enabled: true })
    const res = await f.post(token)
    const same = change.startsWith('same')
    expect(res.status).toBe(same ? 429 : 200)
    expect(sent).toBe(same ? 1 : 2)
  } finally { await f.close() }
})

it('keeps the later date when simultaneous refusals both exceed the daily retry cap', async () => {
  const both = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  let sends = 0
  const f = await ownerFixture({ transport: async function* (_, __, admit) {
    if (!admit()) return
    if (++sends === 1) { await both.promise; throw limited(25 * 86_400_000) }
    both.resolve()
    await release.promise
    throw limited(2 * 86_400_000)
  } })
  try {
    const { token } = await f.issue('pi', 'openai-chat')
    const a = f.post(token), b = f.post(token)
    await Promise.race([a, b])
    release.resolve()
    await Promise.all([a, b])
    const result = await f.post(token)
    const date = new Date(Date.now() + 25 * 86_400_000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    expect(result.headers.get('retry-after')).toBe('86400')
    expect((await result.json()).error.message).toContain(date)
    expect(sends).toBe(2)
  } finally { both.resolve(); release.resolve(); await f.close() }
})

it('does not let the old reply cool a replacement key already verified in the same slot', async () => {
  let sent = 0
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const f = await ownerFixture({ transport: async function* (_, __, admit) {
    if (!admit()) return
    if (++sent === 1) { started.resolve(); await finish.promise; throw limited() }
    yield reply
  } })
  try {
    const { token } = await f.issue('pi', 'openai-chat')
    const first = f.post(token)
    await started.promise
    f.keys.TEST_nanoPlan = 'offline-replacement'
    f.lines.accountsChanged('TEST_nanoPlan')
    f.lines.invalidateProviders()
    await f.lines.verify('nanoPlan')
    finish.resolve()
    expect((await first).status).toBe(429)
    expect((await f.post(token)).status).toBe(200)
    expect(sent).toBe(2)
  } finally { finish.resolve(); await f.close() }
})

it('rechecks an already held seat after another request is refused with the ledger busy', async () => {
  const waiting = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  const dbReady = Promise.withResolvers<void>(), refuse = Promise.withResolvers<void>()
  let sent = 0, attempts = 0
  const f = await ownerFixture({ transport: async function* (_, __, admit) {
    const first = ++attempts === 1
    if (first) { waiting.resolve(); await resume.promise }
    if (!admit()) throw Object.assign(Error('denied'), { status: 503 })
    sent++
    if (!first) { dbReady.resolve(); await refuse.promise; throw limited() }
    yield reply
  } })
  const db = new DatabaseSync(join(f.root, 'gateway/pool.sqlite'))
  try {
    const { token } = await f.issue('pi', 'openai-chat')
    const held = f.post(token)
    await waiting.promise
    const second = f.post(token)
    await dbReady.promise
    db.exec('BEGIN IMMEDIATE')
    refuse.resolve()
    expect((await second).status).toBe(429)
    db.exec('ROLLBACK')
    resume.resolve()
    expect((await held).status).not.toBe(200)
    expect(sent).toBe(1)
    expect(f.lines.seatsOut()).toBe(0)
  } finally { refuse.resolve(); resume.resolve(); db.close(); await f.close() }
})

it('does not advertise a retry on a saved account whose key cannot be read', async () => {
  let sent = 0
  const f = await ownerFixture({ transport: async function* (_, __, admit) {
    if (admit()) { sent++; throw limited() }
    yield reply
  } })
  try {
    const { token } = await f.issue('pi', 'openai-chat')
    await f.command({ kind: 'setGatewayMeteredPools', allow: true })
    await f.owner.stop()
    const read = f.deps.resolveCredential
    const owner = createSmartFlashOwner({ ...f.deps, port: f.initial.port, resolveCredential: async ref => ref === 'TEST_go' ? undefined : read(ref) })
    try {
      await vi.waitFor(async () => expect(await owner.command(status, peer())).toMatchObject({ phase: 'running', allowMeteredPools: false }))
      const res = await f.post(token)
      expect(res.status).toBe(429)
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(3_590)
      expect(sent).toBe(1)
    } finally { await owner.stop() }
  } finally { await f.close() }
})

it('does not treat a quota reset already in the past as an account that can answer now', async () => {
  const f = await ownerFixture({ sibling: true, transport: async function* (_, __, admit) {
    if (admit()) throw limited()
    yield reply
  } })
  try {
    const { token } = await f.issue('pi', 'openai-chat')
    f.meters.nanoPlan2 = nanoMeter(100, true, Date.now() - 3_605_000)
    await f.lines.verify('nanoPlan2')
    const res = await f.post(token)
    expect(res.status).toBe(429)
    expect((await res.json()).error.message).not.toContain('another one')
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(1)
  } finally { await f.close() }
})

it('uses the later of the tool refusal and the reset shown for the same account', async () => {
  let sent = 0
  const f = await ownerFixture({ sibling: true, transport: async function* (_, __, admit) {
    if (admit()) { sent++; throw limited() }
    yield reply
  } })
  try {
    const { token } = await f.issue('pi', 'openai-chat')
    expect((await f.post(token)).status).toBe(429)
    const first = f.resolved.at(-1)!.slice(5)
    f.meters[first] = nanoMeter(100, true, Date.now() - 3_000_000)
    await f.lines.verify(first)
    const second = await f.post(token)
    expect(second.status).toBe(429)
    expect(Number(second.headers.get('retry-after'))).toBeGreaterThan(3_590)
    expect(sent).toBe(2)
  } finally { await f.close() }
})

it('does not admit a late request while the gateway is sending its closing reply', async () => {
  const ready = Promise.withResolvers<void>(), go = Promise.withResolvers<void>()
  let sent = 0
  const f = await ownerFixture({ transport: async function* (_, __, admit) {
    ready.resolve()
    await go.promise
    if (admit()) sent++
    yield reply
  } })
  try {
    const { token } = await f.issue('pi', 'openai-chat')
    const pending = f.post(token)
    await ready.promise
    const shutdown = f.command(off)
    go.resolve()
    expect((await pending).status).toBe(503)
    expect((await shutdown).phase).toBe('off')
    expect(sent).toBe(0)
  } finally { go.resolve(); await f.close() }
})
