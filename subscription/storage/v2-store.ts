/** L2 SSOT-B+ isolated storage under `state/smart-flash-v2/` (M-04 / M-09).
 * Single-doc `config.json` (`fsync+.bak+5× retry`), rebuildable `runtime-cache.json`, `paid-steps.jsonl`,
 * cross-version `instance.lock`, and zero-mutation read-only import from `state/smart-flash-subscriptions/`. */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { LIMIT_GUARD, defaultEndpoints, isValidMonthlyResetDay, validateEndpoints, type EndpointPlan, type EndpointStore } from '../../src/endpoints.ts'
import { asObject, readJsonFile, readState, writeJsonFile } from '../files.ts'
import { PAID_STEPS_FILE } from '../paid-steps.ts'

export const V2_STATE_DIR_NAME = 'smart-flash-v2'
export const V2_SCHEMA_VERSION = 2
export const V2_FILES = Object.freeze({ config: 'config.json', runtimeCache: 'runtime-cache.json', paidSteps: PAID_STEPS_FILE, lock: 'instance.lock', logs: 'logs' })

export interface V2StatePaths {
  readonly root: string; readonly configFile: string; readonly runtimeCacheFile: string
  readonly paidStepsFile: string; readonly lockFile: string; readonly logsDir: string; readonly legacyDir?: string
}
export function resolveV2Paths(v2Root: string, legacyDir?: string): V2StatePaths {
  return {
    root: v2Root, configFile: join(v2Root, V2_FILES.config), runtimeCacheFile: join(v2Root, V2_FILES.runtimeCache),
    paidStepsFile: join(v2Root, V2_FILES.paidSteps), lockFile: join(v2Root, V2_FILES.lock), logsDir: join(v2Root, V2_FILES.logs),
    ...(legacyDir === undefined ? {} : { legacyDir }),
  }
}

export interface V2ConfigDocument {
  schemaVersion: 2; updatedAt: number; importedFromLegacy?: boolean; plan: EndpointPlan
  limitModes?: Record<string, unknown>; sharePolicy?: Record<string, unknown>; picks?: Record<string, unknown>
  compactionPreset?: string; models?: Record<string, string>; keepAwake?: Record<string, unknown>
  keepWarm?: { on: boolean }
  officialOff?: { off: true; by?: 'balance' | 'user'; at: number }
}
export interface V2RuntimeCache { schemaVersion: 2; updatedAt: number; lines: Record<string, { limit?: number; score?: number; scoreAt?: number }> }
export interface LegacyImportResult { readonly found: boolean; readonly config?: V2ConfigDocument; readonly runtimeCache?: V2RuntimeCache }

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const GROUP_ID = /^[a-zA-Z0-9._-]{1,64}$/
const CONFIG_UNREADABLE = '设置没存上：v2 配置文件读不了。请先执行默认重建。'
const CONFIG_CONFLICT = '设置没存上：别处刚改过设置。请再试一次。'
const CONFIG_WRITE_FAILED = '设置没存上：磁盘写不进去。请稍后再试一次。'

const filterStrings = (rec: Record<string, unknown>): Record<string, string> =>
  Object.fromEntries(Object.entries(rec).filter((e): e is [string, string] => typeof e[1] === 'string'))

function parseCacheLines(raw: unknown): V2RuntimeCache['lines'] {
  const lines: V2RuntimeCache['lines'] = {}
  for (const [id, v] of Object.entries(asObject(raw) ?? {})) {
    const row = asObject(v)
    if (!row) continue
    const entry: { limit?: number; score?: number; scoreAt?: number } = {}
    if (isNum(row.limit) && row.limit >= 1) entry.limit = Math.round(row.limit)
    if (isNum(row.score)) entry.score = row.score
    if (isNum(row.scoreAt) && row.scoreAt >= 0) entry.scoreAt = row.scoreAt
    if (Object.keys(entry).length > 0) lines[id] = entry
  }
  return lines
}

export function parseV2Config(raw: unknown): { ok: true; doc: V2ConfigDocument } | { ok: false; newer?: true } {
  const obj = asObject(raw)
  if (!obj) return { ok: false }
  if (typeof obj.schemaVersion === 'number' && obj.schemaVersion > V2_SCHEMA_VERSION) return { ok: false, newer: true }
  if (obj.schemaVersion !== V2_SCHEMA_VERSION) return { ok: false }
  let plan: EndpointPlan
  try { plan = validateEndpoints(obj.plan) } catch { return { ok: false } }
  const lm = asObject(obj.limitModes), sp = asObject(obj.sharePolicy), pk = asObject(obj.picks), md = asObject(obj.models), ka = asObject(obj.keepAwake)
  const warm = asObject(obj.keepWarm)
  const doc: V2ConfigDocument = {
    schemaVersion: V2_SCHEMA_VERSION, updatedAt: isNum(obj.updatedAt) ? obj.updatedAt : 0,
    ...(obj.importedFromLegacy === true ? { importedFromLegacy: true } : {}), plan,
    ...(lm ? { limitModes: lm } : {}), ...(sp ? { sharePolicy: sp } : {}), ...(pk ? { picks: pk } : {}),
    ...(typeof obj.compactionPreset === 'string' ? { compactionPreset: obj.compactionPreset } : {}),
    ...(md ? { models: filterStrings(md) } : {}), ...(ka ? { keepAwake: ka } : {}),
    ...(typeof warm?.on === 'boolean' ? { keepWarm: { on: warm.on } } : {}),
  }
  const off = asObject(obj.officialOff)
  if (off?.off === true) doc.officialOff = { off: true, ...(off.by === 'balance' || off.by === 'user' ? { by: off.by } : {}), at: isNum(off.at) ? off.at : 0 }
  return { ok: true, doc }
}

export const readV2Config = (file: string): V2ConfigDocument | undefined => { const p = parseV2Config(readJsonFile(file)); return p.ok ? p.doc : undefined }
export const writeV2Config = (file: string, doc: V2ConfigDocument): boolean => writeJsonFile(file, { ...doc, schemaVersion: V2_SCHEMA_VERSION, plan: validateEndpoints(doc.plan) }, 2)

/** 0.6.1 reads the switch only if the plan validates. Use an inert compatibility plan
 * until first import, never a snapshot of the accounts still managed in SQLite. */
export function writeKeepWarm(file: string, on: boolean): void {
  const raw = readJsonFile(file)
  let doc = asObject(raw)
  if (raw === undefined && !existsSync(file) && !existsSync(file + '.bak')) {
    const plan = defaultEndpoints()
    for (const ep of plan.endpoints) ep.enabled = false
    doc = { schemaVersion: V2_SCHEMA_VERSION, plan }
  } else if (!doc || !parseV2Config(doc).ok) throw Error('保温设置没存上，现有配置读不了，未覆盖原文件。')
  // Patch the original, not the parsed projection: other versions can own additional fields.
  const next = { ...doc, updatedAt: Date.now(), keepWarm: { ...asObject(doc.keepWarm), on } }
  if (!writeJsonFile(file, next, 2)) throw Error(CONFIG_WRITE_FAILED)
}

function readLegacySqliteReadOnly(sqliteFile: string): EndpointPlan | undefined {
  if (!existsSync(sqliteFile)) return undefined
  const walFile = `${sqliteFile}-wal`
  let scratch: string | undefined, db: DatabaseSync | undefined
  let plan: EndpointPlan | undefined
  try {
    const sqlite = process.getBuiltinModule('node:sqlite')
    if (!sqlite) return undefined
    let source = `${pathToFileURL(sqliteFile).href}?mode=ro&immutable=1`
    if (existsSync(walFile)) {
      scratch = mkdtempSync(join(tmpdir(), 'sf-legacy-ro-'))
      source = join(scratch, 'endpoints.sqlite')
      copyFileSync(sqliteFile, source)
      copyFileSync(walFile, `${source}-wal`)
      if (existsSync(`${sqliteFile}-shm`)) copyFileSync(`${sqliteFile}-shm`, `${source}-shm`)
    }
    db = new sqlite.DatabaseSync(source, { readOnly: true })
    if (scratch) db.exec('PRAGMA busy_timeout=50;')
    // A companion row can replace the legacy row only at the same revision.
    for (const table of ['endpoint_config', 'endpoint_config_v2']) {
      const row = db.prepare(`SELECT rev, body FROM ${table} WHERE singleton=1`).get()
      if (typeof row?.body !== 'string') continue
      const candidate = validateEndpoints(JSON.parse(row.body))
      if (candidate.revision === row.rev && (!plan || row.rev === plan.revision)) plan = candidate
    }
  } catch { /* Older schemas can lack the companion table. Keep the last valid plan. */ } finally {
    try { db?.close() } catch { /* ignore */ }
    if (scratch) { try { rmSync(scratch, { recursive: true, force: true }) } catch { /* ignore */ } }
  }
  return plan
}

/** Strictly read-only import of `state/smart-flash-subscriptions/` (zero mutations/checkpoints in `legacyDir`). */
export function importLegacyStateReadOnly(legacyDir: string, fallbackPlan: EndpointPlan = defaultEndpoints(), now: () => number = Date.now): LegacyImportResult {
  if (!existsSync(legacyDir)) return { found: false }
  const rawPlan = readLegacySqliteReadOnly(join(legacyDir, 'endpoints.sqlite'))
  const resetDays = new Map<string, number>()
  for (const [id, day] of Object.entries(asObject(readState(join(legacyDir, 'endpoints.monthly-resets.json')).ours?.groups) ?? {})) {
    if (resetDays.size < LIMIT_GUARD && GROUP_ID.test(id) && isValidMonthlyResetDay(day)) resetDays.set(id, day)
  }
  const limitModes = readState(join(legacyDir, 'limit-modes.json')).ours, sharePolicy = readState(join(legacyDir, 'share-policy.json')).ours
  const picks = readState(join(legacyDir, 'picks.json')).ours, linesState = readState(join(legacyDir, 'lines.json'))
  const compaction = asObject(readJsonFile(join(legacyDir, 'compaction-preset.json'))), models = asObject(readJsonFile(join(legacyDir, 'models.json')))
  const keepAwake = readState(join(legacyDir, 'keep-awake.json')).ours
  if (!(rawPlan || resetDays.size || limitModes || sharePolicy || picks || linesState.ours || linesState.newer || compaction || models || keepAwake)) return { found: false }
  const basePlan = rawPlan ?? validateEndpoints({ ...fallbackPlan, revision: 0 })
  const plan: EndpointPlan = resetDays.size === 0 ? basePlan
    : { ...basePlan, groups: basePlan.groups.map(g => g.monthlyResetDay === undefined && resetDays.has(g.id) ? { ...g, monthlyResetDay: resetDays.get(g.id)! } : g) }
  const ts = now()
  const config: V2ConfigDocument = {
    schemaVersion: V2_SCHEMA_VERSION, updatedAt: ts, importedFromLegacy: true, plan,
    ...(limitModes ? { limitModes } : {}), ...(sharePolicy ? { sharePolicy } : {}), ...(picks ? { picks } : {}),
    ...(typeof compaction?.preset === 'string' ? { compactionPreset: compaction.preset } : {}),
    ...(models ? { models: filterStrings(models) } : {}), ...(keepAwake ? { keepAwake } : {}),
  }
  const offSrc = [linesState.ours, linesState.newer].find(s => s?.officialOff === true)
  if (offSrc) config.officialOff = { off: true, by: offSrc.offBy === 'user' ? 'user' : 'balance', at: ts }
  return { found: true, config, runtimeCache: { schemaVersion: V2_SCHEMA_VERSION, updatedAt: ts, lines: parseCacheLines(linesState.ours?.lines) } }
}

export class V2EndpointStore implements EndpointStore {
  private readonly file: string; private readonly initial: EndpointPlan; private readonly now: () => number
  private doc: V2ConfigDocument; private locked = false
  constructor(configFile: string, initial: EndpointPlan = defaultEndpoints(), now: () => number = Date.now) {
    this.file = configFile; this.initial = validateEndpoints({ ...initial, revision: 0 }); this.now = now
    this.doc = { schemaVersion: V2_SCHEMA_VERSION, updatedAt: now(), plan: structuredClone(this.initial) }
    this.load()
  }
  get unreadable(): boolean { return this.locked }
  private disabledPlan(rev: number): EndpointPlan { return { ...this.initial, revision: rev, endpoints: this.initial.endpoints.map(e => ({ ...e, enabled: false })) } }
  private load(): void {
    const raw = readJsonFile(this.file)
    if (raw === undefined) { if (existsSync(this.file) || existsSync(`${this.file}.bak`)) this.locked = true; return }
    const parsed = parseV2Config(raw)
    if (!parsed.ok) { this.locked = true; return }
    this.locked = false; this.doc = parsed.doc
  }
  readDocument(): V2ConfigDocument | undefined { this.load(); return this.locked ? undefined : structuredClone(this.doc) }
  writeDocument(mutator: (current: V2ConfigDocument) => V2ConfigDocument): V2ConfigDocument {
    const current = this.readDocument()
    if (!current) throw Error(CONFIG_UNREADABLE)
    const next = mutator(current)
    const valid: V2ConfigDocument = { ...next, schemaVersion: V2_SCHEMA_VERSION, updatedAt: this.now(), plan: validateEndpoints(next.plan) }
    if (!writeV2Config(this.file, valid)) throw Error(CONFIG_WRITE_FAILED)
    this.doc = valid; return structuredClone(valid)
  }
  read(): EndpointPlan { this.load(); return this.locked ? this.disabledPlan(this.doc.plan.revision) : structuredClone(this.doc.plan) }
  save(plan: EndpointPlan): EndpointPlan {
    return this.writeDocument(doc => {
      const value = validateEndpoints(plan)
      if (value.revision !== doc.plan.revision) throw Error(CONFIG_CONFLICT)
      value.revision++
      doc.plan = value
      return doc
    }).plan
  }
  rebuild(): EndpointPlan {
    this.load(); if (!this.locked) return structuredClone(this.doc.plan)
    const nextPlan = validateEndpoints({ ...this.initial, revision: this.doc.plan.revision + 1 })
    const nextDoc: V2ConfigDocument = { schemaVersion: V2_SCHEMA_VERSION, updatedAt: this.now(), plan: nextPlan }
    if (!writeV2Config(this.file, nextDoc)) throw Error(CONFIG_WRITE_FAILED)
    this.locked = false; this.doc = nextDoc; return structuredClone(nextPlan)
  }
}
