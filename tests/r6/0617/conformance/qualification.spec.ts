import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import { getHarness, listHarnesses, renderHarnessPlan } from '../../../../subscription/harness/templates/index.mjs'
import { model, pairs } from './transcripts.ts'

const cli = fileURLToPath(new URL('../../../../scripts/smart-flash-cli.mjs', import.meta.url))
const expected = new Set(pairs.map(([id, wire]) => id + '/' + wire))

test('the owner matrix enumerates 18 canonical clients and 26 distinct pairs', () => {
  assert.equal(new Set(pairs.map(([id]) => id)).size, 18)
  assert.equal(pairs.length, 26)
  assert.equal(expected.size, 26)
  for (const [id, wire] of pairs) {
    const row = getHarness(id)
    assert.equal(row.id, id)
    assert.ok(row.wires.includes(wire))
  }
})

for (const lang of ['en', 'zh'] as const) {
  test(lang + ' templates and aliases report only the exercised wires', () => {
    const rows = listHarnesses({ lang })
    const actual = new Set<string>()
    assert.equal(rows.length, 72)
    assert.equal(rows.filter(r => r.status === 'fixture').length, 18)
    assert.equal(rows.filter(r => r.status === 'guide').length, 54)
    for (const row of rows) {
      const tested = row.wires.filter(w => expected.has(row.id + '/' + w))
      assert.deepEqual(row.fixtureWires, tested)
      assert.ok(Object.isFrozen(row.fixtureWires))
      const settings = { port: 18432, model, lang }
      const defaultGuide = renderHarnessPlan(row.id, settings).guide
      assert.equal(defaultGuide.status, row.status)
      assert.equal(row.status, expected.has(row.id + '/' + row.defaultWire) ? 'fixture' : 'guide')
      const aliases = row.id === 'hermes' ? [...row.aliases, '赫尔墨斯' as const] : row.aliases
      for (const id of [row.id, ...aliases]) {
        assert.equal(getHarness(id, lang), row)
        for (const wire of row.wires.length ? row.wires : [undefined]) {
          const { guide } = renderHarnessPlan(id, { ...settings, wire })
          assert.equal(guide.clientId, row.id)
          assert.equal(guide.lang, lang)
          assert.equal(guide.wire, wire ?? null)
          const pair = row.id + '/' + wire
          assert.equal(guide.status, expected.has(pair) ? 'fixture' : 'guide', pair)
          if (guide.status === 'fixture') actual.add(pair)
        }
      }
    }
    assert.deepEqual(actual, expected)
  })

  test(lang + ' CLI init --list --json reports the default wire qualification of each canonical ID', () => {
    const output = execFileSync(process.execPath, [cli, 'init', '--list', '--json', '--lang', lang], {
      encoding: 'utf8', windowsHide: true, env: {},
    })
    const result = JSON.parse(output)
    assert.equal(result.ok, true)
    assert.equal(result.lang, lang)
    assert.deepEqual(result.harnesses, listHarnesses({ lang }).map(row => ({
      id: row.id, label: row.label, category: row.category, transport: row.transport, wires: row.wires,
      defaultWire: row.defaultWire, writeFormats: row.writeFormats,
      status: expected.has(row.id + '/' + row.defaultWire) ? 'fixture' : 'guide',
    })))
  })
}
