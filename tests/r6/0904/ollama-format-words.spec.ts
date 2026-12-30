/** What a tool prints when no account that can answer now returns JSON. */
import { expect, it } from 'vitest'
import { gatewayRefusal } from '../../../subscription/harness/error-hints.mjs'
import { ownerFixture } from '../0617/owner/fixture.ts'

it('says in the language of DSH that nothing was sent, and keeps status and code', async () => {
  let lang: 'zh' | 'en' = 'zh'
  const f = await ownerFixture({ locale: () => lang })
  try {
    const { token } = await f.issue('pi', 'openai-chat')
    const plan = f.lines.endpointPlan()
    for (const ep of plan.endpoints) ep.enabled = ep.id === 'ollama'
    f.lines.save(plan)
    await f.lines.verify('ollama')
    await f.command({ kind: 'setGatewayMeteredPools', allow: true })
    for (lang of ['zh', 'en'] as const) {
      const reply = await f.post(token, { response_format: { type: 'json_object' } })
      expect([reply.status, await reply.json()]).toEqual([400, { error: { type: 'invalid_request_error', code: 'UNSUPPORTED_RESPONSE_FORMAT',
        message: gatewayRefusal('format', { lang }) } }])
    }
    // A broken setting is still named as that.
    expect(await (await f.post(token, { response_format: { type: 'json_schema' } })).json()).toMatchObject({ error: { message: 'INVALID RESPONSE FORMAT' } })
    expect(await (await f.post(token, { response_format: { type: 'yaml' } })).json()).toMatchObject({ error: { message: 'UNSUPPORTED RESPONSE FORMAT' } })
    expect(f.sent).toEqual([])
  } finally { await f.close() }
})
