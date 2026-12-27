/** 0.6.13：服务商真会回的几种拒绝，以前认错了。样子照官方文档和公开的报告写，出处见各条。真实插件入口、真实 HTTP。 */
import { afterEach, describe, expect, it } from 'vitest'
import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import { line400, mustPay, publicFailureCode, safeFailure } from '../../../subscription/failures.ts'
import { KEY, answer as a, rig, type Line, type Upstream } from './not-sent-rig.ts'
import { SHAPES } from './refusal-shapes.ts'

let open: { close(): Promise<void> } | undefined
afterEach(async () => { await open?.close(); open = undefined })

const MIN = 60_000, QUOTE = '服务商原文：'
const json = (code: number, body: unknown): Upstream => res => { res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body)) }
const shape = (name: string) => SHAPES.find(s => s.name === name)!.up
type Rig = Awaited<ReturnType<typeof rig>>
async function start(up: Partial<Record<Line, Upstream>>, lines: Line[]): Promise<Rig> {
  const t = open = await rig(up, { lines, waitMs: 6 * 60 * MIN })
  if (lines.length > 1) await t.drive(t.rpc('me', { kind: 'setSharePolicy', policy: { mode: 'order', order: lines.map(l => (l === 'qwen' ? 'qwen-token-plan' : l) + '-main') } }))
  return t
}
async function send(t: Rig) {
  const before = t.calls.length, { end } = await t.ask().done(5 * MIN)
  const error = (end as { error?: { message: string; publicCode?: string } } | undefined)?.error
  return { kind: end?.kind, said: error?.message ?? '', to: t.calls.slice(before) }
}
const row = async (t: Rig, line: Line) => (await t.drive(t.rpc('me', { kind: 'read' }))).endpoints.find(e => e.route === (line === 'qwen' ? 'qwen-token-plan' : line))!
/** 同 not-sent.spec.ts：先中文，最多两句，没有内部词。 */
function plain(text: string): void {
  const ours = text.split(QUOTE)[0]!
  expect(ours, text).toMatch(/^(?:[\p{Script=Han}\d]|DeepSeek 官方)/u)
  expect(ours.split('。').filter(Boolean).length, `最多两句：${text}`).toBeLessThanOrEqual(2)
  expect(ours, text).toMatch(/。$/)
  expect(ours.replace(/DSH|API 密钥|DeepSeek|OpenCode Go|Ollama Cloud|\/compact/g, ''), text).not.toMatch(/[A-Za-z]{2,}/)
  expect(ours, text).not.toMatch(/上游|宿主|路由|席位|额度组|都在歇|掐断/)
}
const fail = (status: number, message: string, code = 'HTTP_ERROR'): LlmFailure => ({ code, status, message: `${status}: ${message}` })

// https://commandcode.ai/docs/provider-api
const CC = {
  policy: { error: { type: 'permission_error', code: 'content_policy_refused', message: 'The model refused the request under its content policy.' } },
  upstream: { error: { type: 'permission_error', code: 'upstream_refused', message: "The model's provider refused the request for another reason." } },
  region: { error: { type: 'permission_error', code: 'model_region_unavailable', message: "The model isn't served in your region." } },
}

describe('F-01 · 403 说的是这一条消息，不是账号没订阅', () => {
  it.each([['内容不让答', CC.policy], ['那边的服务商不接', CC.upstream]])('%s：换另一家答；账号不停，下一条照样先用它', async (_name, body) => {
    const t = await start({ qwen: json(403, body) }, ['qwen', 'go'])
    expect(await send(t)).toMatchObject({ kind: 'completed', to: ['qwen', 'go'] })
    expect((await row(t, 'qwen')).status?.kind).not.toBe('permission')
    await t.close()
    const alone = await start({ qwen: json(403, body) }, ['qwen'])
    const r = await send(alone)
    expect([r.kind, r.to]).toEqual(['error', ['qwen']])
    expect(r.said).toMatch(/^请求有误，服务商没接受。请改一改内容再发，还是不行就新开一个对话。服务商原文：403: /)
    alone.set(a.ok)
    expect(await send(alone), '没停住：改了内容直接就通').toMatchObject({ kind: 'completed', to: ['qwen'] })
  }, 60_000)
  it('公开代码里不写成“没权限”', () => {
    for (const body of [CC.policy, CC.upstream]) expect(publicFailureCode(fail(403, JSON.stringify(body.error), 'AUTH'))).toBeUndefined()
  })
  it('这个地区不提供：照旧是没权限，不叫人去 OpenCode 选 Global', async () => {
    const t = await start({ qwen: json(403, CC.region) }, ['qwen'])
    const r = await send(t)
    expect(r.said).toMatch(/^这条线路没权限，已暂停。/)
    expect(r.said).not.toContain('Global')
    expect((await row(t, 'qwen')).status?.kind).toBe('permission')
  }, 60_000)
})

describe('F-02 · 400、401 说的是模型或没开通，不是密钥坏了、也不是消息写错了', () => {
  const MODEL = '这条线路找不到模型，已暂停。请到 DSH「设置 → 模型」核对模型名，改好后再发一次。', RIGHTS = '这条线路没权限，已暂停。'
  it.each<[string, Line, Upstream, string, string]>([
    // https://github.com/eltmon/overdeck/issues/3938
    ['Go 401 模型不支持', 'go', shape('Go 401 说模型不支持'), MODEL, 'model'],
    ['400 unsupported_model', 'qwen', json(400, { error: { type: 'invalid_request_error', code: 'unsupported_model', message: "Model isn't in the catalog" } }), MODEL, 'model'],
    // https://docs.qwencloud.com/api-reference/preparation/error-messages
    ['千问 400 没这个模型', 'qwen', json(400, { error: { type: 'invalid_request_error', code: 'invalid_parameter_error', message: 'Model not exist.' } }), MODEL, 'model'],
    ['千问 400 没开通', 'qwen', json(400, { error: { type: 'invalid_request_error', code: 'invalid_parameter_error', message: 'The product is not activated, please confirm that you have activated products and try again after activation.' } }), RIGHTS, 'permission'],
  ])('%s：停住它、说清楚；有别的就换，之后不再先去撞', async (_name, line, up, said, kind) => {
    const alone = await start({ [line]: up }, [line])
    const r = await send(alone)
    expect([r.kind, r.to]).toEqual(['error', [line]])
    expect(r.said.startsWith(said), r.said).toBe(true)
    expect((await row(alone, line)).status?.kind).toBe(kind)
    await alone.close()
    const other = line === 'go' ? 'ollama' : 'go', two = await start({ [line]: up }, [line, other])
    expect(await send(two)).toMatchObject({ kind: 'completed', to: [line, other] })
    expect(await send(two)).toMatchObject({ kind: 'completed', to: [other] })
  }, 60_000)
  it('公开代码跟着对；真的密钥不对、消息写错不受影响', () => {
    const type = (kind: string, message: string) => JSON.stringify({ type: kind, message })
    expect(publicFailureCode(fail(401, type('ModelError', 'nope')))).toBe('HTTP_404')
    expect(publicFailureCode(fail(401, type('AuthError', 'Model deepseek-v4.1-flash is not supported')))).toBe('HTTP_404')
    expect(publicFailureCode(fail(400, '{"code":"unsupported_model"}'))).toBe('HTTP_404')
    expect(publicFailureCode(fail(400, 'The product is not activated'))).toBe('HTTP_403')
    expect(publicFailureCode(fail(401, type('AuthError', 'Invalid API key.')))).toBe('HTTP_401')
    expect(publicFailureCode(fail(400, 'temperature is not supported'))).toBeUndefined()
    expect(line400({ status: 400, message: '400: the tool says: model not existing' })).toBeUndefined()
  })
})

describe('F-05 · 没付款的几种说法', () => {
  // https://github.com/anomalyco/opencode/pull/49195 ；QwenCloud 错误页 400-Arrearage
  const SAID = ['Insufficient account funds', 'Account invoice is overdue', 'Credit limit exceeded', 'isv.OUT_OF_SERVICE']
  it.each(SAID)('%s', message => {
    for (const status of [400, 401]) expect(mustPay({ code: 'X', status, message: `${status}: {"type":"server_error","message":"${message}"}` })).toBe(true)
    expect(publicFailureCode(fail(400, message))).toBe('HTTP_402')
  })
  it.each(['Account budget exceeded', 'Rate limit exceeded', 'Insufficient permissions', 'Request size limit exceeded', 'The function invoice_overdue is not defined as a tool'])('不是没付款：%s', message => {
    expect(mustPay({ code: 'X', status: 429, message: `429: ${message}` })).toBe(false)
    expect(mustPay({ code: 'X', status: 400, message: `400: ${message}` })).toBe(false)
  })
  it('真发一条：说去付款，不叫人改消息', async () => {
    const t = await start({ go: json(400, { error: { type: 'server_error', message: 'Insufficient account funds' } }) }, ['go'])
    expect((await send(t)).said).toMatch(/^这条线路余额不足或没付款，已暂停。请到服务商那里充值或付款/)
  }, 60_000)
})

describe('F-06 · 服务商原文里只有他说的话', () => {
  const said = (message: string, status = 400) => safeFailure({ code: 'HTTP_ERROR', status, message }).message.split(QUOTE)[1]
  it('Ollama 401 带登录链接：只剩那个词，没有链接、引号和大括号', async () => {
    const t = await start({ ollama: shape('Ollama 401 带登录链接') }, ['ollama'])
    const r = await send(t)
    expect(r.said.split(QUOTE)[1]).toBe('401: unauthorized')
    expect(r.said).not.toContain(KEY)
  }, 60_000)
  it.each<[string, string, number, string | undefined]>([
    ['error 是一句话', '401: {"error":"unauthorized","signin_url":"https://ollama.com/connect?name=PC"}', 401, '401: unauthorized'],
    ['SDK 留下的引号', '401 "unauthorized"', 401, '401: unauthorized'],
    ['error 是代号、message 才是人话', '400: {"error":"invalid_request","message":"temperature is too high"}', 400, '400: temperature is too high'],
    ['error 是对象', '400: {"type":"error","error":{"type":"X","message":"bad param"}}', 400, '400: bad param'],
    ['pi-ai 加了前缀', 'opencode-go API error (400): {"error":{"message":"bad param"}}', 400, 'opencode-go API error (400): bad param'],
    ['message 是空的', '400: {"error":{"message":"","type":"invalid_request_error"}}', 400, undefined],
    ['有前缀、message 是空的', 'opencode-go API error (400): {"error":{"message":""}}', 400, undefined],
    ['message 是空的，error 有话', '400: {"error":"unauthorized","message":""}', 400, '400: unauthorized'],
    ['句子中间的 JSON 是他说的一部分', '400: Failed to parse {"message":"x"} at 3', 400, '400: Failed to parse {"message":"x"} at 3'],
    ['网页太长，标题被截掉了', `502: <!DOCTYPE html><head><style>${'a{}'.repeat(2_500)}</style></head>`, 502, undefined],
    ['标题是空的，有 h1', '502 <!DOCTYPE html><head><title></title></head><body><h1>502 Bad Gateway</h1></body>', 502, '502 Bad Gateway'],
    ['有冒号的网页，标题自己带状态码', '502: <html><head><title>502 Bad Gateway</title></head></html>', 502, '502 Bad Gateway'],
    ['标题没带状态码', '403 <!DOCTYPE html><title>Attention Required! | Cloudflare</title>', 403, '403 Attention Required! | Cloudflare'],
  ])('%s', (_name, message, status, quote) => { expect(said(message, status)).toBe(quote) })
})

describe('F-08 · 403 拦截网页：是网络节点的事，不叫人去查订阅', () => {
  const BLOCKED = '这条线路被安全校验或代理拦截，已暂停。请切换代理节点或网络，再点输入栏的闪电，点右上角「刷新用量」，然后再发一次。服务商原文：403 Attention Required! | Cloudflare'
  const page = shape('403 Cloudflare 拦截网页')
  it('只有这一条线：当场说清楚，不排 6 小时；换了节点再发就通', async () => {
    const t = await start({ go: page }, ['go']), from = Date.now()
    const r = await send(t)
    expect([r.kind, r.to, r.said]).toEqual(['error', ['go'], BLOCKED])
    expect(Date.now() - from).toBeLessThan(MIN)
    plain(r.said)
    expect((await row(t, 'go')).status?.kind, '照旧停着').toBe('permission')
    expect((await send(t)).said, '没换就再发：说的一样').toBe(BLOCKED)
    t.set(a.ok)
    expect(await send(t)).toMatchObject({ kind: 'completed', to: ['go'] })
  }, 60_000)
  it('有别的线路：换过去，之后不再去撞', async () => {
    const t = await start({ go: page }, ['go', 'ollama'])
    expect(await send(t)).toMatchObject({ kind: 'completed', to: ['go', 'ollama'] })
    expect(await send(t)).toMatchObject({ kind: 'completed', to: ['ollama'] })
  }, 60_000)
  it('两家都被拦：两条都数到，还是叫人换节点', async () => {
    const t = await start({ go: page, ollama: page }, ['go', 'ollama'])
    const r = await send(t)
    expect(r.said).toMatch(/^2 条线路都暂时用不了（没权限）。请切换代理节点或网络/)
    expect(r.said).not.toContain('开通了订阅')
    plain(r.said)
  }, 60_000)
  it('公开代码不变；真的没订阅照旧那样说；网页里碰巧有“content policy”也还是拦截', () => {
    const html = '403 <!DOCTYPE html><html><head><title>Blocked</title></head><body>content policy</body></html>'
    expect(publicFailureCode({ code: 'AUTH', status: 403, message: html })).toBe('HTTP_403')
    expect(safeFailure({ code: 'AUTH', status: 403, message: html }).message).toContain('被安全校验或代理拦截')
    expect(safeFailure(fail(403, 'Subscription required')).message).toMatch(/^这条线路没权限，已暂停。请确认这个账号开通了订阅/)
  })
})
