/** Two DSH processes on one data folder: share-policy.json, limit-modes.json and the reset-day file have no revision.
 * What one window sets must survive whatever the other does next, and the other must get to see it. */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

/** Files the disk refuses to replace right now. */
const refused = new Set<string>()
vi.mock('node:fs', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs')>()
  const renameSync: typeof real.renameSync = (from, to) => {
    if ([...refused].some(name => String(to).endsWith(name))) throw Object.assign(Error('EBUSY'), { code: 'EBUSY' })
    real.renameSync(from, to)
  }
  return { ...real, renameSync, default: { ...real, renameSync } }
})
const { LocalEndpointStore } = await import('../../../src/endpoint-store.ts')
const { defaultEndpoints } = await import('../../../src/endpoints.ts')
const { DEFAULT_REGISTRY } = await import('../../../subscription/channels.ts')
const { Lines } = await import('../../../subscription/lines.ts')

const MAIN = 'go-main', TWO = 'go-g2', SHARE = 'share-policy.json', MODES = 'limit-modes.json', DAYS = 'endpoints.monthly-resets.json'
let root: string, now = Date.UTC(2026, 11, 29, 12)
const ends: (() => void)[] = []
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-shared-'))
  vi.spyOn(Date, 'now').mockImplementation(() => now)
})
afterEach(() => {
  refused.clear()
  for (const end of ends.splice(0).reverse()) end()
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
})
const text = (name: string) => readFileSync(join(root, name), 'utf8'), doc = (name: string) => JSON.parse(text(name))
const put = (name: string, value: unknown) => writeFileSync(join(root, name), typeof value === 'string' ? value : JSON.stringify(value))

function open() {
  const seed = defaultEndpoints()
  for (const e of seed.endpoints) e.enabled = e.route === 'go'
  seed.groups.push({ id: TWO, route: 'go', label: 'two', limit: 2 })
  seed.endpoints.push({ id: 'go-2', route: 'go', group: TWO, label: 'two', limit: 2, enabled: true, providerRef: 'opencode-go-2' })
  const store = new LocalEndpointStore(join(root, 'endpoints.sqlite'), seed)
  const lines = new Lines({ store, file: join(root, 'lines.json'), sharePolicyFile: join(root, SHARE), registry: DEFAULT_REGISTRY,
    target: ep => ({ route: ep.route, provider: ep.providerRef ?? ep.route, baseURL: 'https://example.invalid', model: 'flash' }) })
  let closed = false
  const close = () => { if (!closed) { closed = true; lines.dispose(); store.close() } }
  ends.push(close)
  const plan = () => lines.view('panel').endpointPlan
  return {
    store, lines, close, plan,
    day: (id: string) => plan().groups.find(g => g.id === id)!.monthlyResetDay,
    /** What the panel says of an account's limit. */
    fixed: (id: string) => lines.view('panel').groups.find(g => g.id === id)!.limitMode === 'fixed',
    /** One new conversation: the account it went to. */
    async chat(id: string) {
      const seat = await lines.acquire(id, new AbortController().signal)
      expect(seat.admit()).toBe(true)
      seat.finish({ state: 'ok' })
      return seat.endpointId
    },
  }
}
const ratio = (main: number, two: number) => ({ mode: 'ratio' as const, weights: { [MAIN]: main, [TWO]: two } })

it('a cold window follows new ratios even when its first action is a reload that seeds a new group', () => {
  put(SHARE, { version: 1, ...ratio(50, 50), order: [], counts: { [MAIN]: 12, [TWO]: 14 }, countsSince: now })
  const a = open(), b = open()
  b.lines.setSharePolicy(ratio(50, 0))
  const plan = b.plan()
  plan.groups.push({ id: 'go-g3', route: 'go', label: 'three', limit: 1 })
  plan.endpoints.push({ id: 'go-3', route: 'go', group: 'go-g3', label: 'three', limit: 1, enabled: true, providerRef: 'opencode-go-3' })
  b.lines.save(plan)
  a.lines.reload()
  expect(doc(SHARE).weights[TWO]).toBe(0)
  expect(a.lines.sharePolicy().weights[TWO]).toBe(0)
})

it('an old slider or mode button cannot restore a peer’s zero share or overwrite another setting', () => {
  const a = open()
  a.lines.setSharePolicy(ratio(50, 50))
  const b = open(), revision = a.plan().revision
  b.lines.setSharePolicy(ratio(50, 0))
  const slide = { ...ratio(80, 50), edit: { revision, field: [MAIN] } }
  a.lines.setSharePolicy(slide)
  expect(doc(SHARE).weights).toEqual({ [MAIN]: 80, [TWO]: 0 })
  b.lines.setSharePolicy({ mode: 'order', weights: ratio(50, 0).weights, order: [], edit: { revision, field: 'mode' } })
  expect(doc(SHARE).weights).toEqual({ [MAIN]: 80, [TWO]: 0 })
  expect(() => a.lines.setSharePolicy(slide)).toThrow(/另一个窗口/)
  expect(doc(SHARE).mode).toBe('order')
  a.lines.setSharePolicy({ mode: 'order', order: [TWO, MAIN], edit: { revision, field: 'order' } })
  expect(doc(SHARE)).toMatchObject({ weights: { [MAIN]: 80, [TWO]: 0 }, order: [TWO, MAIN] })
})

it('editing a ratio in an old panel cannot change a replacement account or put its own mode back', () => {
  const a = open()
  a.lines.setSharePolicy(ratio(50, 50))
  const b = open(), edit = { revision: a.plan().revision, field: [TWO] }
  const next = b.plan()
  next.endpoints.find(e => e.id === 'go-2')!.providerRef = 'work2'
  b.lines.save(next)
  expect(() => a.lines.setSharePolicy({ ...ratio(50, 70), edit })).toThrow(/另一个窗口/)
  expect(doc(SHARE).weights[TWO]).toBe(50)
})

it('a competing writer keeps a pending mode change in memory and a refused ratio change out of the file', () => {
  const a = open(), b = open()
  a.lines.setSharePolicy(ratio(50, 50))
  const lock = new DatabaseSync(join(root, 'endpoints.sqlite'))
  try {
    lock.exec('BEGIN IMMEDIATE')
    a.lines.setTotalLimit(4)
    expect(a.lines.totalLimit()).toBe(4)
    expect(existsSync(join(root, MODES))).toBe(false)
    expect(() => a.lines.setSharePolicy(ratio(50, 0))).toThrow(/设置没存上/)
    expect(doc(SHARE).weights[TWO]).toBe(50)
    expect(a.lines.sharePolicy().weights[TWO]).toBe(50)
  } finally { lock.close() }
  b.lines.setLimitMode(TWO, 'fixed', 2)
  b.lines.setSharePolicy(ratio(0, 60))
  a.close()
  expect(doc(MODES)).toMatchObject({ groups: { [TWO]: 'fixed' }, totalLimit: 4 })
  expect(doc(SHARE).weights).toEqual({ [MAIN]: 0, [TWO]: 60 })
})

it('a share of 0 set in B stays 0 while A only chats, and A keeps to it', async () => {
  const a = open(); a.lines.setSharePolicy(ratio(50, 50))
  const b = open()
  expect(new Set([await a.chat('c1'), await a.chat('c2')])).toEqual(new Set(['go-1', 'go-2']))
  b.lines.setSharePolicy(ratio(50, 0))
  for (const id of ['c3', 'c4', 'c5']) expect(await a.chat(id)).toBe('go-1')
  expect(a.lines.sharePolicy().weights).toEqual({ [MAIN]: 50, [TWO]: 0 })
  a.close()
  expect(doc(SHARE)).toMatchObject({ mode: 'ratio', weights: { [MAIN]: 50, [TWO]: 0 }, counts: { [MAIN]: 3 } })
})

it.each(['timer', 'shutdown'])('a count A already waited to write does not bring the old share back: %s', async how => {
  const a = open(); a.lines.setSharePolicy(ratio(50, 50))
  const b = open()
  await a.chat('c1')
  b.lines.setSharePolicy(ratio(50, 0))
  if (how === 'shutdown') a.close()
  else await new Promise(done => setTimeout(done, 1_300))
  expect(doc(SHARE).weights[TWO]).toBe(0)
})

it('counts still reach the disk when nobody else changed anything', async () => {
  const a = open(); a.lines.setSharePolicy(ratio(50, 50))
  await a.chat('c1'); await a.chat('c2')
  a.close()
  expect(doc(SHARE).counts).toEqual({ [MAIN]: 1, [TWO]: 1 })
})

it('A setting the total keeps the account B fixed, and both windows show both', () => {
  const a = open(), b = open()
  b.lines.setLimitMode(TWO, 'fixed', 1)
  a.lines.setTotalLimit(4)
  expect(doc(MODES)).toEqual({ version: 1, groups: { [TWO]: 'fixed' }, endpoints: {}, totalLimit: 4 })
  expect([a.fixed(TWO), a.lines.totalLimit()]).toEqual([true, 4])
  expect([b.fixed(TWO), b.lines.totalLimit()]).toEqual([true, 4])
  b.lines.setLimitMode(TWO, 'auto')
  expect(a.fixed(TWO)).toBe(false)
  b.lines.setTotalLimit(null)
  a.lines.setLimitMode(MAIN, 'fixed', 1)
  expect(doc(MODES)).toEqual({ version: 1, groups: { [TWO]: 'auto', [MAIN]: 'fixed' }, endpoints: {} })
})

it('A typing a number for one account keeps the other account B fixed', () => {
  const a = open(), b = open()
  b.lines.setLimitMode(TWO, 'fixed', 1)
  const plan = a.plan(); plan.groups.find(g => g.id === MAIN)!.limit = 1
  a.lines.save(plan)
  expect(doc(MODES).groups).toEqual({ [TWO]: 'fixed', [MAIN]: 'fixed' })
})

it.each(['timer', 'shutdown'])('a total the disk refused is written later without undoing B: %s', async how => {
  const a = open(), b = open()
  refused.add(MODES)
  a.lines.setTotalLimit(4)
  a.lines.setLimitMode(MAIN, 'fixed', 2)
  expect([a.lines.totalLimit(), a.fixed(MAIN), existsSync(join(root, MODES))]).toEqual([4, true, false])
  refused.clear()
  b.lines.view('panel')
  b.lines.setLimitMode(TWO, 'fixed', 1)
  // B's later word on the same account counts, not A's late retry.
  b.lines.setLimitMode(MAIN, 'auto')
  if (how === 'timer') await vi.waitFor(() => expect(doc(MODES).totalLimit).toBe(4), { timeout: 5_000 })
  else a.close()
  expect(doc(MODES)).toEqual({ version: 1, groups: { [TWO]: 'fixed', [MAIN]: 'auto' }, endpoints: {}, totalLimit: 4 })
  if (how === 'timer') expect([a.fixed(TWO), a.fixed(MAIN), a.lines.totalLimit()]).toEqual([true, false, 4])
})

it('A sees the day B set, and setting another account keeps it', () => {
  const a = open(); a.lines.setMonthlyResetDay(TWO, 5)
  const b = open()
  expect(b.day(TWO)).toBe(5)
  b.lines.setMonthlyResetDay(TWO, 9)
  expect(a.day(TWO)).toBe(9)
  a.lines.setMonthlyResetDay(MAIN, 3)
  expect(doc(DAYS).groups).toEqual({ [TWO]: 9, [MAIN]: 3 })
  expect([b.day(TWO), b.day(MAIN)]).toEqual([9, 3])
  b.lines.setMonthlyResetDay(TWO, null)
  expect([a.day(TWO), a.day(MAIN)]).toEqual([undefined, 3])
  a.lines.setMonthlyResetDay(MAIN, 4)
  expect(doc(DAYS).groups).toEqual({ [MAIN]: 4 })
})

it('A reading between B’s plan and B’s day file sees the day a second later, and never writes the old one back', () => {
  const a = open(); a.lines.setMonthlyResetDay(TWO, 5)
  const b = open()
  b.lines.setMonthlyResetDay(TWO, 9)
  const after = text(DAYS)
  put(DAYS, { version: 1, groups: { [TWO]: 5 } })
  expect(a.day(TWO), 'the file is not there yet').toBe(5)
  put(DAYS, after)
  // Anything else that reads the stored plan must not hide that A still shows the old day.
  a.store.read()
  a.lines.setMonthlyResetDay(MAIN, 3)
  expect(doc(DAYS).groups).toEqual({ [TWO]: 9, [MAIN]: 3 })
  b.plan(); b.lines.setMonthlyResetDay(TWO, 12)
  const next = text(DAYS)
  put(DAYS, { version: 1, groups: { [TWO]: 9, [MAIN]: 3 } })
  expect(a.day(TWO)).toBe(9)
  put(DAYS, next)
  now += 1_000
  expect(a.day(TWO)).toBe(12)
})

it('a day the disk refused stays in force and is written by the next save, beside B’s', () => {
  const a = open(), b = open()
  refused.add(DAYS)
  a.lines.setMonthlyResetDay(MAIN, 3)
  expect([a.day(MAIN), existsSync(join(root, DAYS))]).toEqual([3, false])
  refused.clear()
  b.plan(); b.lines.setMonthlyResetDay(TWO, 9)
  expect([a.day(MAIN), a.day(TWO)]).toEqual([3, 9])
  const plan = a.plan(); plan.groups.find(g => g.id === MAIN)!.label = 'renamed'
  a.lines.save(plan)
  expect(doc(DAYS).groups).toEqual({ [MAIN]: 3, [TWO]: 9 })
})

it('a day an early 0.2.27 build left in SQLite is moved out by the next save', () => {
  open().close()
  const db = new DatabaseSync(join(root, 'endpoints.sqlite')), row = db.prepare('SELECT rev,body FROM endpoint_config').get()!
  const plan = JSON.parse(String(row.body))
  plan.groups.find((g: { id: string }) => g.id === TWO).monthlyResetDay = 7
  db.prepare('INSERT OR REPLACE INTO endpoint_config_v2 VALUES (1,?,?)').run(row.rev!, JSON.stringify(plan))
  db.close()
  const a = open()
  expect(a.day(TWO)).toBe(7)
  a.lines.setMonthlyResetDay(MAIN, 3)
  expect(doc(DAYS).groups).toEqual({ [TWO]: 7, [MAIN]: 3 })
  expect(a.day(TWO)).toBe(7)
})

it.each([['cut', '{"version":1,'], ['of another shape', '{"version":1}'], ['missing', undefined]] as const)(
  'files that are %s while A runs change nothing in it, and its next change repairs them', async (_what, bytes) => {
    const a = open()
    a.lines.setSharePolicy(ratio(60, 40)); a.lines.setSharePolicy(ratio(50, 0))
    a.lines.setTotalLimit(3); a.lines.setTotalLimit(4); a.lines.setLimitMode(TWO, 'fixed', 1)
    a.lines.setMonthlyResetDay(TWO, 5); a.lines.setMonthlyResetDay(TWO, 9)
    // The backups hold the values before the last ones.
    for (const name of [SHARE, MODES, DAYS]) if (bytes === undefined) rmSync(join(root, name)); else put(name, bytes)
    const other = new LocalEndpointStore(join(root, 'endpoints.sqlite'))
    other.save(other.read()); other.close()
    expect(a.lines.view('panel').settingsNotice).toBeUndefined()
    expect([a.lines.totalLimit(), a.fixed(TWO), a.day(TWO)]).toEqual([4, true, 9])
    expect(a.lines.sharePolicy().weights).toEqual({ [MAIN]: 50, [TWO]: 0 })
    a.lines.setMonthlyResetDay(MAIN, 3)
    a.lines.setTotalLimit(5)
    await a.chat('c1')
    a.close()
    expect(doc(DAYS).groups).toEqual({ [TWO]: 9, [MAIN]: 3 })
    expect(doc(MODES)).toMatchObject({ groups: { [TWO]: 'fixed' }, totalLimit: 5 })
    expect(doc(SHARE).weights).toEqual({ [MAIN]: 50, [TWO]: 0 })
    if (bytes === '{"version":1,') for (const name of [SHARE, MODES, DAYS])
      expect(readdirSync(root).filter(n => n.startsWith(name + '.unreadable-')), name).toHaveLength(1)
    expect(readdirSync(root).filter(n => n.includes('.tmp.'))).toEqual([])
  })

it('beside a newer version’s files both windows follow the .v1.json ones', () => {
  const later = JSON.stringify({ version: 2, groups: { [TWO]: 28 }, later: 1 })
  for (const name of [SHARE, MODES, DAYS]) put(name, later)
  const a = open(), b = open(), side = (name: string) => doc(name.replace('.json', '.v1.json'))
  b.lines.setSharePolicy(ratio(50, 0)); b.lines.setLimitMode(TWO, 'fixed', 1); b.lines.setMonthlyResetDay(TWO, 9)
  expect([a.day(TWO), a.fixed(TWO), a.lines.sharePolicy().weights[TWO]]).toEqual([9, true, 0])
  a.lines.setTotalLimit(4); a.lines.setMonthlyResetDay(MAIN, 3)
  expect(side(MODES)).toMatchObject({ groups: { [TWO]: 'fixed' }, totalLimit: 4 })
  expect(side(DAYS).groups).toEqual({ [TWO]: 9, [MAIN]: 3 })
  for (const name of [SHARE, MODES, DAYS]) expect(text(name)).toBe(later)
})
