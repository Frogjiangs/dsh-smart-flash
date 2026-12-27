/** 对话里的报错先说中文：是什么、下一步做什么；服务商的原文留在最后。公开错误码、状态和重试时间不变。 */
import { createUserMessage, type LlmFailure } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { LIVE_CODES, ourError, publicFailureCode, safeFailure, tell } from '../../../subscription/failures.ts'
import { FakeRouter, adapterHost, status } from '../history/fixture.ts'

const NEXT = '稍后再发。'
const RATE = `这条线路限流中，多半是请求太频繁。请${NEXT}`
const QUOTA = '这条线路的额度用完了。请等额度恢复后再发。'
const FAULT = `这条线路暂时出了故障。请${NEXT}`
const json = (message: string) => JSON.stringify({ error: { message } })

it.each([
  ['只有一层', '401: {"message":"Invalid API key","type":"authentication_error"}', '401: Invalid API key'],
  ['外面套着 error', '400 {"type":"error","error":{"type":"bad","message":"第一行\\n\\"name\\" 不对"}}', '400 第一行\n"name" 不对'],
  ['太长，被截断在后面', '400: {"message":"Invalid value","details":"aaaa', '400: Invalid value'],
  ['原话里又包着一段', JSON.stringify({ error: { message: '{"error":{"message":"no such model"}}' } }), 'no such model'],
  ['整页网页，里面也有花括号', '502 <html><head><style>a{}</style><title>502 Bad Gateway</title></head><script>x={"message":"js"}</script></html>', '502 Bad Gateway'],
  ['话里夹着一段，后面还有话', '400: Bad input {"message":"hi"} missing recipient', '400: Bad input {"message":"hi"} missing recipient'],
  ['没有 message', '400: {"detail":"nope"}', '400: {"detail":"nope"}'],
  ['message 是空的：他什么也没说', '400: {"message":""}', undefined],
])('服务商的原话只留那一句，不贴整段代码：%s', (_name, message, shown) => {
  expect(safeFailure({ status: 400, code: 'INVALID_REQUEST', message }).message.split('服务商原文：')[1]).toBe(shown)
})

describe('429 和 5xx 有一句中文开头', () => {
  it.each<[string, LlmFailure, string, string]>([
    ['请求太频繁', { status: 429, code: 'RATE_LIMIT', message: `429 ${json('Too many requests')}` }, RATE, 'RATE_LIMITED'],
    ['看不出原因的 429', { status: 429, code: 'RATE_LIMIT', message: '429 status code (no body)' }, RATE, 'RATE_LIMITED'],
    ['额度用完', { status: 429, code: 'RATE_LIMIT', message: `429 ${json('Weekly limit reached')}` }, QUOTA, 'QUOTA_EXCEEDED'],
    ['DSH 认出的额度', { status: 429, code: 'QUOTA', message: `429 ${json('You are out of credits')}` }, QUOTA, 'QUOTA_EXCEEDED'],
    ['借 429 报的故障', { status: 429, code: 'RATE_LIMIT', message: `429 ${json('Upstream unavailable, bad gateway')}` }, FAULT, 'UPSTREAM_UNAVAILABLE'],
    ['500', { status: 500, code: 'SERVER', message: `500 ${json('boom')}` }, FAULT, 'HTTP_500'],
    ['502', { status: 502, code: 'SERVER', message: '502 Bad Gateway' }, FAULT, 'HTTP_502'],
    ['503', { status: 503, code: 'SERVER', message: `503 ${json('overloaded')}` }, FAULT, 'HTTP_503'],
    ['504', { status: 504, code: 'SERVER', message: '504 Gateway Timeout' }, FAULT, 'UPSTREAM_TIMEOUT'],
    ['529', { status: 529, code: 'SERVER', message: '529 overloaded_error' }, FAULT, 'UPSTREAM_UNAVAILABLE'],
  ])('%s', (_name, given, lead, publicCode) => {
    const failure = { ...given, providerRetryAfterMs: 7_000 }
    expect(publicFailureCode(failure)).toBe(publicCode)
    expect(safeFailure(failure)).toEqual({ ...failure, publicCode, message: failure.message.endsWith('(no body)') ? lead : `${lead}服务商原文：${failure.message.replace(/\{"error":\{"message":"(.*)"\}\}/, '$1')}` })
  })

  it('换线没成时 step.ts 把 QUOTA 换成我们自己的代码：仍说额度用完，不说太频繁', async () => {
    const body = json('You exceeded your current quota, please check your plan and billing details.')
    const host = await adapterHost(() => new Response(body, { status: 429, headers: { 'content-type': 'application/json' } }),
      new FakeRouter((_c, i) => i === 0 ? { route: 'go' } : Object.assign(new Error('没有可用的订阅接入点'), { code: LIVE_CODES.NO_ROUTE })))
    try {
      const finish = (await host.run({ messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'quota probe' }] })] })).at(-1)
      const failure = finish?.type === 'finish' && finish.reason.kind === 'error' ? finish.reason.failure : undefined
      expect(failure).toMatchObject({ code: LIVE_CODES.NO_ROUTE, status: 429 })
      expect(failure?.message.startsWith('这条线路的额度用完了')).toBe(true)
      expect(failure?.message).not.toContain('频繁')
    } finally {
      await host.close()
    }
  })

  it('已经用过官方余额的那一步：先说这件事，服务商的原因只说一遍，提醒可能再扣费', () => {
    for (const [status, lead] of [[429, RATE], [503, FAULT]] as const) {
      const from = { status, code: 'SERVER', message: `${status} overloaded` }
      const out = safeFailure(tell({ ...from, code: 'STREAM_CLOSED' }, { from, paid: true }))
      expect(out.message).toBe(`这一步已经用过官方余额，不会自动再用；${lead.split('。')[0]!.replace('这条线路', '订阅线路')}。点右下角的 ▶（继续生成）可能再扣费；不想扣费，就先关掉官方余额。服务商原文：${status} overloaded`)
      expect(out.code).toBe('STREAM_CLOSED')
    }
  })

  it('原文里的 Key 照样打码', () => {
    const key = 'sk-' + 'lead-secret-9876543210'
    for (const code of [429, 503]) {
      const out = safeFailure({ status: code, code: 'SERVER', message: `${code} rejected ${key}` }, [key])
      expect(out.message).toContain('服务商原文：')
      expect(out.message).not.toContain('secret')
    }
  })
})

it('401–404：开头不变，不再重复右侧已有的代码', () => {
  for (const [code, name] of [[401, 'AUTH'], [402, 'BILLING'], [403, 'AUTH'], [404, 'MODEL_NOT_FOUND']] as const) {
    const { message } = safeFailure({ status: code, code: name, message: `${code} raw words` })
    expect(message).toMatch(/^这条线路.+。服务商原文：\d{3} raw words$/)
    expect(message).not.toContain(name)
  }
  // 没有状态码的连接失败：不是服务商说的话，只说中文。
  expect(safeFailure({ code: 'TRANSPORT', message: 'plain' }).message).toBe(`这条线路连不上服务商。请检查网络或代理后再发。`)
})

it.each([[429, RATE], [503, FAULT]] as const)('真走一遍：唯一的线路回 %i、换线没成，对话里先看到中文', async (code, lead) => {
  const host = await adapterHost(() => status(code, { 'retry-after': '7' }),
    new FakeRouter((_c, i) => i === 0 ? { route: 'go' } : ourError('SMART_FLASH_LIVE_BUSY')))
  try {
    const chunks = await host.run({ messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'lead probe' }] })] })
    const finish = chunks.at(-1)
    const failure = finish?.type === 'finish' && finish.reason.kind === 'error' ? finish.reason.failure : undefined
    expect(failure?.status).toBe(code)
    const [what, next] = lead.split('。')
    expect(failure?.message).toBe(`${what}；上一条还没结束。${next}。服务商原文：${code}: fixture ${code}`)
  } finally {
    await host.close()
  }
})
