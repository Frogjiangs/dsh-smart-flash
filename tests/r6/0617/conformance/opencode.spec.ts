import assert from 'node:assert/strict'
import { test } from 'vitest'
import { checkTurn, loopback } from './loopback.ts'
import { json, model, prompt, user } from './transcripts.ts'

for (const [version, wire, provider] of [
  [1, 'chat', '@ai-sdk/openai-compatible'],
  [2, 'chat', '@opencode/ai/providers/openai-compatible'],
  [2, 'responses', '@opencode/ai/providers/openai-compatible/responses'],
  [2, 'messages', '@opencode/ai/providers/anthropic'],
] as const) {
  test('OpenCode v' + version + ' / ' + wire + ' uses the authorized model and one version segment', () =>
    loopback(async ({ issue, sends, gateway }) => {
      const cli = issue('opencode', wire, { opencodeVersion: version })
      const config = JSON.parse(cli.guide.snippet)
      const row = version === 1 ? config.provider.smart_flash : config.providers.smart_flash
      assert.equal(version === 1 ? row.npm : row.package, provider)
      assert.deepEqual(Object.keys(row.models), [model])
      assert.doesNotMatch(cli.endpoint, /v1\/v1/)
      assert.ok(cli.endpoint.startsWith(gateway.baseUrl + '/v1/'))
      const list = await json(await cli.get())
      assert.equal(list.object, 'list')
      assert.deepEqual(list.data.map((m: { id: string }) => m.id), [model])
      assert.deepEqual(list.data[0].capabilities.wires, [wire])
      const denied = await cli.post({ ...prompt[wire], model: 'not-listed' })
      assert.equal((await json(denied, 403)).error.code, 'model_denied')
      const answer = await json(await cli.post(prompt[wire]))
      assert.equal(answer.model, model)
      const text = wire === 'chat' ? answer.choices[0].message.content
        : wire === 'responses' ? answer.output[0].content[0].text : answer.content[0].text
      assert.equal(text, 'main')
      assert.equal(sends.length, 1)
      checkTurn(sends[0], 'opencode', wire)
      assert.deepEqual(sends[0].messages, [{ role: 'user', blocks: [{ kind: 'text', value: user.content }] }])
    }))
}
