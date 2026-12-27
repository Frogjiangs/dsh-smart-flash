/** Windows-only open-file EPERM lock checks split from gates-r6.spec.ts so the rest of gates-r6 runs on Linux/cluster. */
import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { Lines, type Target } from '../../../subscription/lines.ts'
import { rig, text } from '../audit/final/rig.ts'

const temps: string[] = []
afterEach(() => { while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true }) })
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'a-v30-r6-win32-'))
  temps.push(d)
  return d
}
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
const tmps = (dir: string) => readdirSync(dir).filter(n => n.includes('.tmp'))

function memStore(plan: EndpointPlan) {
  const s = {
    plan: structuredClone(plan),
    read: () => structuredClone(s.plan),
    save: (next: EndpointPlan) => {
      s.plan = structuredClone({ ...next, revision: next.revision + 1 })
      return structuredClone(s.plan)
    },
  }
  return s as EndpointStore & typeof s
}
const T: Record<string, Target> = {
  go: { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
  [OFFICIAL_BALANCE_ROUTE]: { route: OFFICIAL_BALANCE_ROUTE, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
}
const target = (ep: EndpointConfig): Target => {
  const t = T[ep.route]
  if (!t) throw Error('NOT_CONFIGURED')
  return t
}
function plan(o: { go?: number; ollama?: number; official?: number } = {}): EndpointPlan {
  const go = o.go ?? 1, ol = o.ollama ?? 1, official = o.official ?? 0
  return {
    revision: 1,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go', limit: Math.max(1, go) },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: Math.max(1, ol) },
      { id: 'ds-main', route: OFFICIAL_BALANCE_ROUTE, label: '官方', limit: Math.max(1, official) },
    ],
    endpoints: [
      { id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: Math.max(1, go), enabled: go > 0, providerRef: 'opencode-go' },
      { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: Math.max(1, ol), enabled: ol > 0, providerRef: 'ollama-cloud' },
      { id: 'ds-1', label: '官方', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', limit: Math.max(1, official), enabled: official > 0,
        paidApproved: official > 0, providerRef: 'deepseek' },
    ],
  }
}
const make = (p: EndpointPlan, extra: Partial<ConstructorParameters<typeof Lines>[0]> = {}) =>
  new Lines({ store: memStore(p), registry: DEFAULT_REGISTRY, target, ...extra })

describe('R6/R7 Windows · matrix26 persist: limit-modes.v1.json held open never throws or truncates', () => {
  it('matrix26 persist: v2 state files kept byte for byte, the v1 ones written beside them, a v1 file held open never truncated', async () => {
    const files: Record<string, string> = {
      'limit-modes.json': JSON.stringify({ version: 2, future: 'keep-modes', groups: {}, endpoints: {} }, null, 2) + '\n',
      'learned-limits.json': JSON.stringify({ version: 2, future: 'keep-learned', groups: {} }, null, 2) + '\n',
      'speed-stats.json': JSON.stringify({ version: 2, future: 'keep-speed', groups: {} }, null, 2) + '\n',
    }
    const before: Record<string, string> = {}
    const r = await rig(call => text(call.model, 'speed sample'), {
      seed: dir => {
        mkdirSync(dir, { recursive: true })
        for (const [name, body] of Object.entries(files)) {
          writeFileSync(join(dir, name), body)
          before[name] = sha(join(dir, name))
        }
      },
    })
    temps.push(r.home)
    const dir = r.stateDir
    try {
      const a = await r.create('owner-main')
      await r.turn(a, '[T:pv2-1] generate speed sample')
      const v1 = join(dir, 'limit-modes.v1.json')
      expect(JSON.parse(readFileSync(v1, 'utf8')).version).toBe(1)
      const held = readFileSync(v1, 'utf8')
      const fd = openSync(v1, 'r')
      try {
        const view = await r.rpc('owner-main', { kind: 'read' })
        const group = (view.endpointPlan.groups as { id: string; route: string }[]).find(g => g.route === 'go')?.id ?? 'go-main'
        // R7: as matrix26 calls it, nothing caught: the panel's call resolves, the mode is in force at once.
        await r.rpc('owner-main', { kind: 'setLimitMode', groupId: group, mode: 'fixed', limit: 1 })
        const after = await r.rpc('owner-main', { kind: 'setTotalLimit', limit: 2 })
        const go = (after.endpoints as { route: string; limitMode: string; limit: number }[]).find(e => e.route === 'go')
        expect(go).toMatchObject({ limitMode: 'fixed', limit: 1 })
        expect(after.capacity).toMatchObject({ userTotalLimit: 2 })
        if (process.platform === 'win32') expect(readFileSync(v1, 'utf8'), 'the file held open is left whole').toBe(held)
      } finally {
        closeSync(fd)
      }
      expect(JSON.parse(readFileSync(v1, 'utf8')).version).toBe(1)
      expect(readdirSync(dir).some(n => n.includes('.tmp.'))).toBe(false)
    } finally {
      await r.close(true)
    }
    for (const name of Object.keys(files)) expect(sha(join(dir, name)), name).toBe(before[name])
  }, 30_000)

  it('a newer limit-modes.json and its .v1.json held open (matrix26 D4): in force at once, both files whole, no .tmp, written once let go', () => {
    const dir = tmp()
    const modes = join(dir, 'limit-modes.json')
    const v1 = join(dir, 'limit-modes.v1.json')
    writeFileSync(modes, JSON.stringify({ version: 2, future: 'keep-modes', groups: {}, endpoints: {} }, null, 2) + '\n')
    const l = make(plan({ go: 2, ollama: 1 }), { file: join(dir, 'lines.json') })
    const main = sha(modes)
    const held = readFileSync(v1, 'utf8')
    const fd = openSync(v1, 'r')
    try {
      expect(() => l.setLimitMode('go-main', 'fixed', 1)).not.toThrow()
      expect(() => l.setTotalLimit(3)).not.toThrow()
      expect(l.totalLimit(), 'the cap is in force in memory').toBe(3)
      expect(l.view('panel').endpoints.find(e => e.id === 'go-1')).toMatchObject({ limitMode: 'fixed', limit: 1 })
      expect(l.view('panel').capacity).toMatchObject({ userTotalLimit: 3 })
      if (process.platform === 'win32') expect(readFileSync(v1, 'utf8'), 'the file held open is never truncated').toBe(held)
      expect(tmps(dir)).toEqual([])
    } finally {
      closeSync(fd)
    }
    l.dispose()
    expect(JSON.parse(readFileSync(v1, 'utf8')), 'written at the end once the disk lets go')
      .toMatchObject({ version: 1, groups: { 'go-main': 'fixed' }, totalLimit: 3 })
    expect(sha(modes), 'the newer version\'s file is never written').toBe(main)
    expect(tmps(dir)).toEqual([])
  })
})
