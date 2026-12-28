import { createClientLimiter as create } from '../../../subscription/gateway-client-caps.mjs'

// These cases test the limits themselves, so they set the defaults that an owner now has to choose.
const createClientLimiter = options => create({ defaultMaxConcurrent: 2, maxPerWindow: 30, ...options })

export function registerClientCaps(test) {
  const assert = process.getBuiltinModule('assert/strict')
  const source = new URL('../../../subscription/gateway-client-caps.mjs', import.meta.url)

  function take(caps, id) {
    const grant = caps.acquire(id)
    assert.equal(grant.ok, true, id)
    return grant.release
  }

  function denied(caps, id, reason, retryAfterSec) {
    assert.deepEqual(caps.acquire(id), { ok: false, status: 429, code: 'RATE_LIMITED', reason, retryAfterSec })
  }

  test('a busy hermes cannot consume the slots for claude-code', () => {
    const caps = createClientLimiter({ now: () => 0 })
    caps.setClientCap('hermes', { maxConcurrent: 1 })
    const done = take(caps, 'hermes')
    denied(caps, 'hermes', 'concurrency', 1)
    const one = take(caps, 'claude-code'), two = take(caps, 'claude-code')
    denied(caps, 'claude-code', 'concurrency', 1)
    assert.deepEqual(caps.snapshot(), {
      hermes: { active: 1, limit: 1, windowUsed: 1, windowLimit: 30 },
      'claude-code': { active: 2, limit: 2, windowUsed: 2, windowLimit: 30 },
    })
    one()
    two()
    done()
  })

  test('window slides per admission, rounds seconds up and expires at the exact boundary', () => {
    let t = 0
    const caps = createClientLimiter({ maxPerWindow: 2, now: () => t })
    take(caps, 'codex-cli')()
    t = 2_500
    take(caps, 'codex-cli')()
    denied(caps, 'codex-cli', 'burst', 8)
    t = 9_999
    denied(caps, 'codex-cli', 'burst', 1)
    take(caps, 'opencode')()
    t = 10_000
    take(caps, 'codex-cli')()
    denied(caps, 'codex-cli', 'burst', 3)
    t = 12_500
    take(caps, 'codex-cli')()
    t = 22_500
    assert.equal(caps.snapshot()['codex-cli'].windowUsed, 0)
  })

  test('lowering a live burst cap waits for enough expirations and keeps other overrides', () => {
    let t = 0
    const caps = createClientLimiter({ windowMs: 3_000, now: () => t })
    caps.setClientCap('nanobot', { maxConcurrent: 1 })
    take(caps, 'nanobot')()
    t = 1_500
    take(caps, 'nanobot')()
    caps.setClientCap('nanobot', { maxPerWindow: 1 })
    denied(caps, 'nanobot', 'burst', 3)
    t = 4_499
    denied(caps, 'nanobot', 'burst', 1)
    t++
    const done = take(caps, 'nanobot')
    assert.deepEqual(caps.snapshot().nanobot, { active: 1, limit: 1, windowUsed: 1, windowLimit: 1 })
    done()
  })

  test('overlapping limits keep the earliest possible retry even after release', () => {
    let t = 0
    const caps = createClientLimiter({ defaultMaxConcurrent: 1, maxPerWindow: 1, windowMs: 2_001, now: () => t })
    const done = take(caps, 'zeroclaw')
    denied(caps, 'zeroclaw', 'concurrency', 3)
    done()
    denied(caps, 'zeroclaw', 'burst', 3)
    t = 2_001
    take(caps, 'zeroclaw')()
  })

  test('triple release cannot free a sibling or underflow the active count', () => {
    const caps = createClientLimiter()
    const a = take(caps, 'openclaw'), b = take(caps, 'openclaw')
    for (let i = 0; i < 3; i++) a()
    assert.equal(caps.snapshot().openclaw.active, 1)
    const c = take(caps, 'openclaw')
    denied(caps, 'openclaw', 'concurrency', 1)
    b()
    c()
    for (let i = 0; i < 3; i++) c()
    assert.equal(caps.snapshot().openclaw.active, 0)
  })

  test('revoke and stop forget caps and isolate late releases from a new grant', () => {
    const caps = createClientLimiter({ maxClients: 2 })
    caps.setClientCap('hermes', { maxConcurrent: 1, maxPerWindow: 3 })
    const old = take(caps, 'hermes')
    take(caps, 'opencode')()
    caps.clearClient('hermes')
    assert.deepEqual(Object.keys(caps.snapshot()), ['opencode'])
    const next = take(caps, 'hermes')
    old()
    assert.deepEqual(caps.snapshot().hermes, { active: 1, limit: 2, windowUsed: 1, windowLimit: 30 })
    caps.reset()
    assert.deepEqual(caps.snapshot(), {})
    const current = take(caps, 'hermes')
    next()
    assert.equal(caps.snapshot().hermes.active, 1)
    current()
  })

  test('evicts in final release order and refuses overflow while every client is active', () => {
    const caps = createClientLimiter({ maxClients: 2 })
    const a = take(caps, 'a'), b = take(caps, 'b')
    denied(caps, 'c', 'concurrency', 1)
    assert.equal(caps.setClientCap('c', { maxConcurrent: 1 }), false)
    b()
    a()
    take(caps, 'c')()
    assert.deepEqual(Object.keys(caps.snapshot()).sort(), ['a', 'c'])
  })

  test('200 clients and 10,000 churn steps keep 64 entries including the active grant', () => {
    const caps = createClientLimiter({ now: () => 0 })
    const done = take(caps, 'pinned')
    for (let i = 1; i <= 10_000; i++) {
      take(caps, 'c' + i)()
      if (i <= 200 || i % 500 === 0) {
        const view = caps.snapshot()
        assert.equal(Object.keys(view).length, Math.min(i + 1, 64))
        assert.equal(view.pinned.active, 1)
        if (i >= 64) assert.equal(view['c' + (i - 63)], undefined)
      }
    }
    done()
  })

  test('snapshots are frozen copies with only public IDs and counts', () => {
    const caps = createClientLimiter()
    const id = '00000000-0000-4000-8000-000000000001'
    const done = take(caps, id)
    const view = caps.snapshot()
    assert.ok(Object.isFrozen(view) && Object.isFrozen(view[id]))
    done()
    assert.deepEqual(view[id], { active: 1, limit: 2, windowUsed: 1, windowLimit: 30 })
    assert.equal(caps.snapshot()[id].active, 0)
    for (const bad of ['a@example.invalid', 'x'.repeat(43), 'bearer', 'a'.repeat(32)]) {
      assert.throws(() => caps.acquire(bad), TypeError)
    }
    assert.deepEqual(Object.keys(caps.snapshot()), [id])
  })

  test('invalid limits cannot disable bounds or replace an existing cap', () => {
    for (const invalid of [0, -1, 1.5, NaN, Infinity]) {
      assert.throws(() => createClientLimiter({ maxClients: invalid }), RangeError)
      assert.throws(() => createClientLimiter({ maxPerWindow: invalid }), RangeError)
    }
    const caps = createClientLimiter()
    caps.setClientCap('a', { maxConcurrent: 1 })
    assert.throws(() => caps.setClientCap('a', { maxConcurrent: 2, maxPerWindow: 0 }), RangeError)
    assert.equal(caps.snapshot().a.limit, 1)
  })

  test('browser module has no imports or Node globals', () => {
    const code = process.getBuiltinModule('fs').readFileSync(source, 'utf8')
    assert.doesNotMatch(code, /\b(?:import|require|process|Buffer)\b|node:/)
  })

  // A supplied esbuild CLI enables the bundle check without installing any packages.
  const binary = process.env.ESBUILD_BINARY_PATH
  if (binary) test('esbuild browser bundle contains no Node imports', () => {
    const file = process.getBuiltinModule('url').fileURLToPath(source)
    const bundle = process.getBuiltinModule('child_process').execFileSync(binary,
      [file, '--bundle', '--platform=browser', '--format=esm'], { encoding: 'utf8', windowsHide: true })
    assert.match(bundle, /export\s*\{[^}]*createClientLimiter/)
    assert.doesNotMatch(bundle, /node:|\brequire\s*\(/)
  })
}
