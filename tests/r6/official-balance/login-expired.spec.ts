/** 用 DSH 登录的账号付官方余额：登录过期时说的是重新登录，不是检查 API Key；服务商在错误里写出的登录令牌不留在对话和
 * 会话存档里。填 API Key 的官方、Go、Ollama 的报错一个字不变。真实插件入口、真实会话循环和存档，服务商是假的，令牌也是。 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { receiptHint, sessionFacts } from '../../../subscription/client-live.tsx'
import type { LiveView } from '../../../subscription/contracts.ts'
import { LIVE_CODES, loginFailure, safeFailure, tell } from '../../../subscription/failures.ts'
import { MESSAGES_URL, makeAccountHost, officialRowOf, settle, waitFor, waitOfficialReady, type AccountHost } from '../atk032/i/account-host.ts'
import { followup } from '../service/host-fixture.ts'
import { KEY, answer, rig, type Line } from '../service/not-sent-rig.ts'
import { messagesError, messagesInBandError, messagesText } from './messages-double.ts'

const open: { close(): Promise<void> }[] = []
afterEach(async () => { for (const h of open.splice(0).reverse()) await h.close() })

/** 真实令牌长什么样不知道，DSH 只要求是可见字符。拼出来，免得被当成真密钥。 */
const TOKENS = {
  普通长串: 'Qm9ndXNMb2dpblRva2VuRm9yVGVzdHM4MjM3NDY1MTA5',
  带加号斜杠: 'x7Rk+Pq2Lm9/Vt4Zc8Bn1+Hd6Wf3Ys5Jg0/Ka7Te2Uo9==',
  带横线下划线: 'f3Kd9_aQ7-mZ2xW8_pL4vT6-rB1nY5_cH0sJ',
  十六进制: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  JWT: [Buffer.from('{"alg":"HS256"}').toString('base64url'), Buffer.from('{"sub":"tester-1"}').toString('base64url'), 'c2lnbmF0dXJlLXRlc3Q'].join('.'),
}
const ALL = Object.values(TOKENS)
/** 服务商可能的写法：原样、Bearer、只写前半截或后半截、放在 JSON 里、放在网址里。对话里最多留 600 个字，所以写得短。 */
const echo = (t: string) => `raw ${t} head ${t.slice(0, 16)}... tail ...${t.slice(-14)} json ${JSON.stringify({ token: t })}`
const ECHO = `Bearer ${ALL[0]} url https://api.deepseek.com/login?token=${ALL[0]} ${ALL.map(echo).join(' ')} end`
const HIDDEN = `${ALL.map(() => 'raw *** head *** tail *** json {"token":"***"}').join(' ')} end`
const leaked = (text: string, t: string): string[] => Array.from({ length: t.length - 9 }, (_, i) => t.slice(i, i + 10)).filter(piece => text.includes(piece))
const files = (dir: string): string[] => readdirSync(dir).flatMap(n => { const p = join(dir, n); return statSync(p).isDirectory() ? files(p) : [p] })

type Failure = { code: string; message: string; status?: number }
/** 只开着官方余额，用登录账号付；`reply` 是假的 DeepSeek。 */
async function login(reply: (n: number) => Response) {
  const h: AccountHost = await makeAccountHost()
  open.push(h)
  await h.waitAccount()
  await h.setOfficial(true, { disableSubscriptions: true })
  await waitOfficialReady(h)
  let sent = 0
  const rest = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
    new Request(input, init).url === MESSAGES_URL ? reply(sent++) : rest(input, init))
  const agent = await h.host.create('login-talk')
  const view = () => h.host.ctx.typertGateway.invoke({
    peer: h.host.ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId: 'login-talk', command: { kind: 'read' } },
  }) as Promise<LiveView>
  const fails: Failure[] = [], ends: string[] = []
  h.host.ctx.on('session/event', (_s, ev) => {
    const e = ev as unknown as { type: string; data: { reason?: { kind: string; failure?: Failure; error?: Failure } } }
    if (e.type !== 'turn/end') return
    ends.push(e.data.reason!.kind)
    const failure = e.data.reason!.failure ?? e.data.reason!.error
    if (failure) fails.push(failure)
  })
  return {
    h, ends, fails, sent: () => sent,
    /** 面板上「上次回答」后面的提示。 */
    hint: async () => { const v = await view(); return receiptHint(sessionFacts(v).lastUsed, v) },
    say: async (text = '你好') => { await followup(agent, text); return fails.at(-1)! },
    /** 本机留下的所有文件，等到会话存档写进了这次的错误（DSH 隔一两秒才写）。 */
    kept: () => waitFor(() => {
      const all = files(h.host.home).map(f => [f, readFileSync(f).toString('utf8')] as const)
      return all.some(([f, text]) => f.includes('sessions') && text.includes(fails.at(-1)!.message.slice(0, 20))) ? all : undefined
    }, 'the error in the session file', 15_000),
  }
}
const WAY = '请在 DSH 左下角「更多 → 登录」登录 DeepSeek'
const EXPIRED = `DeepSeek 登录已过期，官方余额已暂停。${WAY}，再发一次。`

describe('登录过期', () => {
  it('401：整句话说登录，没有 API Key；登录后自己恢复', async () => {
    let expired = true
    const t = await login(() => {
      if (!expired) return messagesText('回来了')
      // DSH 自己的做法：令牌被拒就作废，状态变成没登录。
      t.h.account!.feed.push({ state: { status: 'signed-out' } })
      return messagesError(401, 'Authentication Fails, your login has expired')
    })
    const failure = await t.say()
    expect(failure.message).toBe(`${EXPIRED}服务商原文：Authentication Fails, your login has expired`)
    expect([failure.status, t.sent()]).toEqual([401, 1])
    await settle()
    const row = officialRowOf(await t.h.invoke()) as { status: { kind: string }; reason?: string }
    expect(row.status.kind, '面板上是「未接入」，旁边写着去登录，不是「密钥失效」').toBe('unset')
    expect(JSON.stringify(row)).not.toMatch(/Key|密钥/)
    expect(await t.hint()).toBe(`登录已过期：${WAY}。`)
    // DSH 这时已经是没登录：再发一条，说的还是那条路。
    expect((await t.say('还没登录就再发')).message).toBe(`这条线路暂时用不了（登录已过期）。${WAY}，再发一次。`)
    expect(t.sent()).toBe(1)
    expired = false
    t.h.account!.feed.push({ state: { status: 'credential-stored' } })
    await waitOfficialReady(t.h)
    await t.say('再发一次')
    expect([t.ends.at(-1), t.fails.length, t.sent()]).toEqual(['completed', 2, 2])
  })

  it('没重新登录就再发一条：不再发出去，还是说登录已过期，不说密钥', async () => {
    const t = await login(() => messagesError(401, 'Authentication Fails'))
    await t.say()
    const again = await t.say('再发一次')
    expect([again.message, t.sent()]).toEqual([`这条线路暂时用不了（登录已过期）。${WAY}，再发一次。`, 1])
    expect(officialRowOf(await t.h.invoke())).toMatchObject({ status: { kind: 'signin' }, reason: `登录已过期：${WAY}，之后自动恢复` })
  })

  it('自己退出了登录再发：说还没登录、去哪儿登录，不叫他去加订阅账号；一笔也不发', async () => {
    const t = await login(() => messagesText())
    t.h.account!.feed.push({ state: { status: 'signed-out' } })
    await waitFor(async () => (officialRowOf(await t.h.invoke()).status as { kind: string }).kind === 'unset' || undefined, 'signed out')
    expect((await t.say()).message).toBe(`官方余额还没登录。${WAY}，或到「设置 → 模型」添加 DeepSeek API 密钥，再发一次。`)
    expect(t.sent()).toBe(0)
  })

  it('登录好好的，只是太忙：面板说稍后再发，不说账号换了绑定', async () => {
    const t = await login(() => messagesError(503, 'overloaded'))
    // 太忙就自己接着排，这条消息不会马上结束。
    void t.say().catch(() => {})
    expect(await waitFor(async () => await t.hint() || undefined, 'the panel to say so')).toBe('线路故障：请稍后再发，或换一条线路。')
  })

  it('发出前 DSH 就说没登录（同时在跑的另一笔先碰到过期）：也说重新登录，不说重启 DSH', async () => {
    const t = await login(() => messagesText())
    ;(t.h.double as unknown as { signedIn: () => boolean }).signedIn = () => false
    const failure = await t.say()
    expect(failure.message).toBe(EXPIRED)
    expect(t.sent()).toBe(0)
  })

  it('订阅也用不了：先说登录，再说订阅几点恢复；叫人做的是重新登录', () => {
    const from = loginFailure({ status: 401, code: 'ACCOUNT_TOKEN_INVALID', message: 'DeepSeek Messages request failed (401)' })
    const then = tell({ code: LIVE_CODES.NO_ROUTE, message: '' }, { noLine: { lines: 1, full: 0, out: ['quota'], back: '20:16' } })
    expect(safeFailure(tell({ ...from }, { from, then, official: true })).message)
      .toBe(`DeepSeek 登录已过期，官方余额已暂停；另外 1 条线路的额度用完了，约 20:16 恢复。${WAY}，再发一次。`)
  })
})

/** 出了半句话再报错。 */
const halfThenError = (message: string): Response => new Response([
  { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '半句' } },
  { type: 'error', error: { type: 'api_error', message } },
].map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })

describe('登录令牌被服务商写进错误里', () => {
  const HOW: Record<string, (message: string) => Response> = {
    ...Object.fromEntries([400, 401, 402, 403, 404, 429, 500, 503].map(s => [String(s), (m: string) => messagesError(s, m)])),
    流里报错: m => messagesInBandError('api_error', m), 出了半句再报错: halfThenError,
  }
  it.each(Object.keys(HOW))('%s：对话文字和本机的文件里都找不到它的任何 10 个连续字符', async how => {
    const t = await login(() => HOW[how]!(ECHO)), said = t.say()
    // 这两种会接着排：关掉官方，它才带着服务商的原话结束。
    if (how === '429' || how === '503') {
      await waitFor(() => t.sent() || undefined, 'the refusal')
      await settle()
      await t.h.setOfficial(false)
    }
    const failure = await said, kept = await t.kept()
    expect(t.sent()).toBe(1)
    for (const [kind, token] of Object.entries(TOKENS)) {
      expect(leaked(JSON.stringify(t.fails), token), `${kind}：对话文字`).toEqual([])
      for (const [file, text] of kept) expect(leaked(text, token), `${kind}：${file}`).toEqual([])
    }
    expect(failure.message, '其余的字还在').toContain(HIDDEN)
  }, 60_000)

  it('平常的英文报错照原样留着：型号、错误名、日期、网址', async () => {
    const plain = 'invalid_request_error: InvalidRequestError, Authentication not needed for deepseek-flash (deepseek-v4.1-flash-1214), try again at 2026-12-22T03:00:00Z or after 1766372400 s: image_base64 must be base64-encoded. See https://api-docs.deepseek.com/quick_start/error_codes and https://api.deepseek.com/anthropic/v1/messages'
    const t = await login(() => messagesError(400, plain))
    expect((await t.say()).message).toBe(`请求有误，服务商没接受。请改一改内容再发，还是不行就新开一个对话。服务商原文：${plain}`)
  })
})

describe('别的线路一个字不变', () => {
  // JWT 的样子所有线路本来就遮。
  const LONG = ALL.slice(0, 4).join(' ')
  const FIX = '请到 DSH「设置 → 模型」核对密钥，改好后再发一次。服务商原文：'
  const OWN: Partial<Record<Line, string>> = { go: KEY, ollama: 'a10-offline-test-ollama', official: 'TEST_ONLY_say_official_key_1' }
  const KEY_BAD = `这条线路的密钥无效，已暂停。${FIX}`
  it.each<[Line, string]>([['go', KEY_BAD], ['ollama', KEY_BAD], ['official', `官方余额${KEY_BAD}`]])('%s：401 还是说检查 API Key；长串照旧，自己的 Key 照旧遮住', async (line, lead) => {
    const t = await rig({ [line]: answer.status(401, `login token ${LONG} ${OWN[line]}`) }, { lines: [line] })
    open.push(t)
    const said = async () => (await t.ask().done()).end as { error?: Failure; failure?: Failure }
    const first = await said()
    expect((first.failure ?? first.error)!.message).toBe(`${lead}401: login token ${LONG} ***`)
  }, 60_000)
  it.each([400, 500])('Go %s：长串照旧', async status => {
    const t = await rig({ go: answer.status(status, `trace ${TOKENS.普通长串} ${KEY}`) }, { lines: ['go'] })
    open.push(t)
    const end = (await t.ask().done()).end as { error?: Failure; failure?: Failure }
    expect((end.failure ?? end.error)!.message).toMatch(new RegExp(`服务商原文：${status}: trace ${TOKENS.普通长串} \\*\\*\\*$`))
  }, 60_000)
})
