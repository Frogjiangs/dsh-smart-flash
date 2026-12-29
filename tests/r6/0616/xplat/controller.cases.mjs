import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createPlatformKeepAwakeDriver } from '../../../../subscription/keep-awake-drivers.mjs'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createKeepAwake, DEFAULT_KEEP_AWAKE_GRACE_MS } from '../../../../subscription/keep-awake.ts'

export function registerController(test) {
  test('explicit Linux fixture and disabled flag opt out without touching a driver', () => {
    const driver = { hold: assert.fail, release: assert.fail }
    for (const options of [{ platform: 'linux' }, { platform: 'freebsd', driver }, { platform: 'win32', disabled: true, driver }]) {
      const c = createKeepAwake(options)
      c.begin().end(true)
      c.setEnabled(false)
      c.setEnabled(true)
      c.dispose()
      assert.equal(c.status().state, 'unsupported')
    }
  })

  for (const platform of ['darwin', 'linux', 'win32']) {
    test(platform + ' accepts the old driver shape, shares a hold and preserves future preferences', () => {
      assert.equal(DEFAULT_KEEP_AWAKE_GRACE_MS, 600000)
      const dir = mkdtempSync(join(tmpdir(), 'awake-'))
      const path = join(dir, 'keep-awake.json')
      writeFileSync(path, '{"version":2,"enabled":false}')
      let held = 0, released = 0
      const driver = { hold() { held++; return 'active' }, release() { released++ } }
      const c = createKeepAwake({ platform, driver, statePath: path })
      try {
        const h = c.begin(), k = c.begin()
        h.end()
        h.end()
        assert.deepEqual([held, released, c.status().state], [1, 0, 'active'])
        k.end(true)
        assert.equal(c.status().state, 'active')
        assert.equal(c.setEnabled(false).state, 'idle')
        assert.deepEqual([held, released], [2, 1])
        assert.equal(readFileSync(path, 'utf8'), '{"version":2,"enabled":false}')
        assert.deepEqual(JSON.parse(readFileSync(join(dir, 'keep-awake.v1.json'))), { version: 1, enabled: false })
      } finally { c.dispose(); rmSync(dir, { recursive: true, force: true }) }
    })
  }

  test('disposal inside hold releases the newly acquired resource once', () => {
    let held = false, releases = 0
    const driver = {
      hold() { controller.dispose(); held = true; return 'active' },
      release() { releases++; held = false },
    }
    const controller = createKeepAwake({ platform: 'linux', driver })
    controller.begin().end(true)
    controller.dispose()
    assert.equal(held, false)
    assert.equal(releases, 1)
    assert.equal(controller.status().state, 'idle')
  })

  const native = ['linux', 'darwin'].includes(process.platform) ? test : test.skip
  native('native POSIX hold releases the helper or reports an unavailable desktop', async () => {
    let closed
    const driver = createPlatformKeepAwakeDriver({
      spawn(bin, args, options) {
        const proc = spawn(bin, args, options)
        closed = once(proc, 'close', { signal: AbortSignal.timeout(60_000) })
        return proc
      },
    })
    // A busy machine can stretch one release. If it really waited for the helper, all three would be slow.
    let elapsed = Infinity
    for (let n = 0; n < 3; n++) {
      closed = undefined
      try {
        const result = driver.hold()
        assert.ok(['active', 'battery', 'unsupported'].includes(result))
        if (result === 'active') assert.ok(closed)
      } finally {
        const start = performance.now()
        driver.release()
        elapsed = Math.min(elapsed, performance.now() - start)
      }
      if (closed) await closed
    }
    assert.ok(elapsed < 50)
    assert.equal(driver.isActive(), false)
  })

  test('failed holds wait for a toggle and unsupported is terminal', () => {
    const results = ['failed', 'active', 'unsupported']
    let released = 0
    const c = createKeepAwake({ platform: 'linux', driver: { hold: () => results.shift(), release() { released++ } } })
    const first = c.begin(), second = c.begin()
    assert.deepEqual([c.status().state, results.length], ['failed', 2])
    c.setEnabled(false)
    assert.equal(c.setEnabled(true).state, 'active')
    first.end()
    second.end(true)
    c.begin().end(true)
    c.dispose()
    assert.deepEqual([c.status().state, results.length, released], ['unsupported', 0, 2])
  })
}
