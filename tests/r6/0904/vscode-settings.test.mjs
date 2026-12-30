import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BYOK_SETTING_KEY as key, planVscodeByokDisable as remove, planVscodeByokEnable as add } from '../../../scripts/cli/vscode-settings.mjs'

const sources = [
  '{}', '{}\n', '{ }', '{\n}\n', '\uFEFF{}\r\n', '{"x":3}', '{"x":3}\n', '{"x":3,}\n',
  '{\n  "x": true, // hi\n}\n', '{\n "foo" : "y"\n}\n', '{  "a":true  }',
  '{\r\n  // note\r\n  "z": 123,\r\n}\r\n', '{ /* mine */ }', '{ //a \n}\n', '{"x":true //hi\n}',
  '\n', '  \n\n', '', '\uFEFF', '\uFEFF \r\n\t', ' \t // { } \r\n{ "theme":"light", }  ',
  ' \n /*{*/ { /* } */ "mine": [1,2,{"abc":true}], "a" : "\\n", } // }',
  '{\n\t"x": {"chat.agentHost.byokModels.enabled": false},\n\t"my-file": "test",\n}\n',
  '{\n // before\n "x": [{"a":1},], /* { */\n}\n', '{\r\n  "x":true\n}\r\n', '{ "text": "true,]}", "zone": null }',
]
for (const [index, text] of sources.entries()) {
  test('VS Code settings are byte-identical after adding and removing the switch, case ' + (index + 1), () => {
    const before = Buffer.from(text)
    const enabled = add(before)
    assert.equal(enabled.status, 'updated')
    assert.equal(add(enabled.bytes).status, 'unchanged')
    const disabled = remove(enabled.bytes, false, enabled.blank)
    assert.equal(disabled.changed, true)
    assert.deepEqual(disabled.nextBytes, before)
    assert.equal(remove(disabled.nextBytes, false).changed, false)
  })
}

test('settings created on connect go away, later changes are preserved', () => {
  const enabled = add(undefined)
  assert.equal(enabled.status, 'created')
  assert.equal(remove(enabled.bytes, true).status, 'deleted')
  const changed = Buffer.from(enabled.bytes.toString().replace('true', 'true,\n  "my.font": 12'))
  assert.deepEqual(JSON.parse(remove(changed, true).nextBytes.toString()), { 'my.font': 12 })
})

test('a blank file at connect does not justify removing later comments, false or unrelated settings', () => {
  const blank = add(Buffer.from('   \r\n'))
  const edited = Buffer.from(blank.bytes.toString().replace('true', 'true, // mine\r\n  "x": false'))
  const cleaned = remove(edited, false, blank.blank)
  assert.match(cleaned.nextBytes.toString(), /\/\/ mine/)
  assert.match(cleaned.nextBytes.toString(), /"x": false/)
  const off = Buffer.from('{"' + key + '":false}')
  assert.equal(remove(off, true, blank.blank).changed, false)
  assert.throws(() => add(off), /CONFIG_CONFLICT/)
})

test('0.9.3 last-entry format and user-edited positions can still be removed', () => {
  const old = Buffer.from('{\n  "name":"A", // user line\n  "' + key + '": true\n}\n')
  const user = remove(old, false).nextBytes.toString()
  assert.equal(user, '{\n  "name":"A" // user line\n}\n')
  const moved = Buffer.from('{"a": 1,"' + key + '" : true, "b": 2}')
  assert.deepEqual(JSON.parse(remove(moved, false).nextBytes.toString()), { a: 1, b: 2 })
})
