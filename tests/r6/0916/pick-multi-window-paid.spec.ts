/** R1 end-to-end billing regression: two windows pick different sessions, Go runs out while official balance is ON,
 * and after restart the session pinned to Go stays on Go and triggers zero unexpected official paid requests. */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { planForDesktop } from '../../../subscription/host-providers-helpers.ts'
import { Lines } from '../../../subscription/lines.ts'
import { sessionTag } from '../../../subscription/run-log.ts'
import { MAX_PICKS } from '../../../subscription/shared-settings.ts'
import { MIN, world, type World } from '../service/seat-decision-rig.ts'

const open: World[] = []
afterEach(async () => {
  for (const w of open.splice(0)) await w.close()
})

function openPeerWindow(w: World) {
  const root = join(w.home, 'state', 'smart-flash-subscriptions')
  const store = new LocalEndpointStore(join(root, 'endpoints.sqlite'), planForDesktop(DEFAULT_REGISTRY))
  const lines = new Lines({
    store,
    registry: DEFAULT_REGISTRY,
    file: join(root, 'lines.json'),
    sharePolicyFile: join(root, 'share-policy.json'),
    target: ep => ({
      route: ep.route,
      provider: ep.providerRef ?? ep.route,
      model: 'deepseek-v4.1-flash',
      baseURL: 'https://example.invalid',
    }),
  })
  return {
    lines,
    close: () => {
      lines.dispose()
      store.close()
    },
  }
}

it.each([false, true])('two-window picks survive restart without unexpected official billing (peerWindow=%s)', async other => {
  const w = await world({ lines: { go: 2, ol: 2, pay: 2 }, left: { go: 50, ol: 50 } })
  open.push(w)
  const peer = openPeerWindow(w)
  try {
    await w.pick('a', 'go')
    if (other) peer.lines.pick('b', 'ollama', 'user')
  } finally {
    peer.close()
  }

  // Both subscription routes are exhausted while official balance is enabled:
  // pinned 'a' (Go) must stop instead of falling back to official balance and paying.
  const back = Date.now() + 5 * 60 * MIN
  w.readings.go.spent = { back }
  w.readings.ol.spent = { back }
  await w.restart()
  await w.rpc({ kind: 'refresh' })
  await w.say('a')
  await w.pass(3 * MIN)

  expect(w.paid('a')).toBe(0)
  expect(w.paid()).toBe(0)
  expect((await w.panel('a')).pick).toBe('go')
  if (other) {
    w.talk('b')
    expect((await w.panel('b')).pick).toBe('ollama')
  }
})

it(`evicting the oldest pick at the ${MAX_PICKS}-entry cap from another window never drops an active session to auto or pays official`, async () => {
  const w = await world({ lines: { go: 2, ol: 2, pay: 2 }, left: { go: 50, ol: 50 } })
  open.push(w)
  // Window A opens and pins 'a' to Go (entry #1 in picks.json).
  await w.pick('a', 'go')
  // Seed (MAX_PICKS - 2) peer entries after 'a' on disk, then open peer window to cross MAX_PICKS via real pick().
  const picksPath = join(w.home, 'state', 'smart-flash-subscriptions', 'picks.json')
  const baseDoc = JSON.parse(readFileSync(picksPath, 'utf8')) as { version: number; picks: [string, unknown][] }
  const at0 = Date.now()
  const seeded: [string, unknown][] = Array.from({ length: MAX_PICKS - 2 }, (_, idx) => [
    sessionTag(`fill-${idx + 1}`),
    { pick: 'ollama', picked: { by: 'user', at: at0 + idx + 1 } },
  ])
  writeFileSync(picksPath, JSON.stringify({ version: 1, picks: [...baseDoc.picks, ...seeded] }))
  const peer = openPeerWindow(w)
  try {
    peer.lines.pick('fill-last', 'ollama', 'user')
    // Sync Window A while 'a' is still in picks.json.
    expect((await w.panel('a')).pick).toBe('go')

    // Peer window picks the (MAX_PICKS + 1)-th session: 'a' is evicted from picks.json WITHOUT a cleared marker.
    peer.lines.pick('overflow', 'ollama', 'user')
    const afterEvict = JSON.parse(readFileSync(picksPath, 'utf8')) as { picks: [string, unknown][] }
    expect(afterEvict.picks).toHaveLength(MAX_PICKS)
    expect(afterEvict.picks.some(([t]) => t === sessionTag('a'))).toBe(false)

    // Both subscription routes are exhausted while official balance is ON:
    // Window A's active session 'a' must keep its Go pin in memory and incur 0 official charges.
    const back = Date.now() + 5 * 60 * MIN
    w.readings.go.spent = { back }
    w.readings.ol.spent = { back }
    await w.rpc({ kind: 'refresh' })
    await w.say('a')
    await w.pass(3 * MIN)

    expect(w.paid('a')).toBe(0)
    expect(w.paid()).toBe(0)
    expect((await w.panel('a')).pick).toBe('go')

    // Control: an explicit switch-to-auto (with a cleared marker) from the peer still syncs live.
    peer.lines.pick('a', 'auto', 'user')
    expect((await w.panel('a')).pick).toBe('auto')
  } finally {
    peer.close()
  }
})
