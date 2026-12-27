import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { defaultEndpoints } from '../../../src/endpoints.ts'
import { importLegacyStateReadOnly, readV2Config, V2EndpointStore } from '../../../subscription/storage/v2-store.ts'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sf-v2-store-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

it('禁用 SQLite 时，仍能从备份读取保温关闭和旧版官方关闭状态', () => {
  const file = join(dir, 'config.json')
  writeFileSync(file, '{')
  writeFileSync(file + '.bak', JSON.stringify({ schemaVersion: 2, plan: defaultEndpoints(), keepWarm: { on: false } }))
  writeFileSync(join(dir, 'lines.json.bak'), JSON.stringify({ version: 1, officialOff: true, offBy: 'user' }))
  const result = execFileSync(process.execPath, ['--no-experimental-sqlite', '--input-type=module', '-e', `
    import { readV2Config, importLegacyStateReadOnly } from './subscription/storage/v2-store.ts'
    const [file, dir] = process.argv.slice(1)
    console.log(JSON.stringify([readV2Config(file)?.keepWarm, importLegacyStateReadOnly(dir).config?.officialOff]))
  `, file, dir], { encoding: 'utf8' })
  expect(JSON.parse(result)).toEqual([{ on: false }, { off: true, by: 'user', at: expect.any(Number) }])
})

it.each(['DELETE', 'WAL'])('旧库 %s 只读导入，同版本选扩展表，版本冲突或扩展损坏时保留主表', mode => {
  const db = new DatabaseSync(join(dir, 'endpoints.sqlite'))
  try {
    db.exec(`PRAGMA journal_mode=${mode}`)
    const plan = { ...defaultEndpoints(), revision: 4 }
    db.exec('CREATE TABLE endpoint_config(singleton, rev, body)')
    db.prepare('INSERT INTO endpoint_config VALUES (1, 4, ?)').run(JSON.stringify(plan))
    const bytes = () => readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name))])
    const read = () => {
      const before = bytes()
      const imported = importLegacyStateReadOnly(dir)
      expect(bytes()).toEqual(before)
      return imported.config?.plan
    }
    expect(read()).toEqual(plan)
    const full = structuredClone(plan)
    full.groups[0]!.limitMode = 'fixed'
    db.exec('CREATE TABLE endpoint_config_v2(singleton, rev, body)')
    db.prepare('INSERT INTO endpoint_config_v2 VALUES (1, 4, ?)').run(JSON.stringify(full))
    expect(read()).toEqual(full)
    db.prepare('UPDATE endpoint_config_v2 SET rev=3, body=?').run(JSON.stringify({ ...full, revision: 3 }))
    expect(read()).toEqual(plan)
    db.exec("UPDATE endpoint_config_v2 SET rev=4, body='{'")
    expect(read()).toEqual(plan)
  } finally {
    db.close()
  }
})

it('保存只递增一次并保留关闭选择，拒绝冲突和新版文件，显式重建才替换', () => {
  const file = join(dir, 'config.json')
  const store = new V2EndpointStore(file)
  const plan = store.read()
  store.writeDocument(doc => ({ ...doc, keepWarm: { on: false } }))
  const before = readFileSync(file, 'utf8')
  expect(store.save(plan).revision).toBe(1)
  expect(readV2Config(file)).toMatchObject({ plan: { revision: 1 }, keepWarm: { on: false } })
  expect(readFileSync(file + '.bak', 'utf8')).toBe(before)
  expect(() => store.save(plan)).toThrow('别处刚改过设置')
  expect(readFileSync(file + '.bak', 'utf8')).toBe(before)
  writeFileSync(file, '{"schemaVersion":3}')
  expect(store.read().endpoints.every(e => !e.enabled)).toBe(true)
  expect(() => store.save(plan)).toThrow('配置文件读不了')
  expect(readFileSync(file, 'utf8')).toBe('{"schemaVersion":3}')
  expect(store.rebuild().revision).toBe(2)
  expect(readFileSync(file + '.bak', 'utf8')).toBe('{"schemaVersion":3}')
})
