import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ownerFixture } from '../0617/owner/fixture.ts'

it('the local gateway reports an incompatible caps file without forwarding or changing its contents', async () => {
  const f = await ownerFixture({ off: true })
  try {
    const dir = join(f.root, 'gateway'), file = join(dir, 'client-caps.v1.json')
    mkdirSync(dir, { recursive: true })
    const original = JSON.stringify({ schemaVersion: 7, rules: [{ tool: 'private-future-name' }] }) + '\r\n'
    writeFileSync(file, original)
    await f.lines.verify('nanoPlan')
    const started = await f.command({ kind: 'setGatewayEnabled', enabled: true })
    expect(started.phase).toBe('running')
    const view = await f.command({ kind: 'gatewayStatus' })
    expect(view.capStore).toEqual({ unreadable: true, unsupported: true, rejected: 0 })
    expect(JSON.stringify(view)).not.toContain('private-future-name')
    expect(f.sent).toHaveLength(0)
    await f.command({ kind: 'setGatewayEnabled', enabled: false })
    expect(readFileSync(file, 'utf8')).toBe(original)
  } finally { await f.close() }
})
