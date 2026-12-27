/** 安全检查 · 服务商报错里的字会进对话和存档。太长的截断；控制符、改变文字方向的符号、看不见的字去掉；
 * 响应头里的请求编号截短、打码。中文、emoji、代码里的换行和制表符一个不少。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { safeFailure } from '../../../subscription/failures.ts'
import { createN19Harness, streamCall } from '../audit/n19/_harness.ts'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const char = String.fromCharCode
const ESC = char(27), BEL = char(7), CSI = char(0x9b)
const FLIP = char(0x202e), ISOLATE = char(0x2066), ZERO_WIDTH = char(0x200b)
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu
const named = (text: string) => [...new Set(text.match(HIDDEN) ?? [])].map(c => 'U+' + c.codePointAt(0)!.toString(16).padStart(4, '0'))
/** 假 Key，拼出来的。 */
const KEY = ['made', 'up', 'key', 'for', 'this', 'exam', '4417'].join('')
type Failure = Parameters<typeof safeFailure>[0]
const refusal = (message: string, more: object = {}): Failure => ({ code: 'INVALID_REQUEST', status: 400, message, ...more }) as Failure

const open: { close(): Promise<void> }[] = []
afterEach(async () => { for (const h of open.splice(0)) await h.close() })

/** 真实插件入口、假服务商。 */
async function refused(message: string, headers: Record<string, string> = {}) {
  const h = await createN19Harness((_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json', ...headers })
    res.end(JSON.stringify({ error: { message, type: 'invalid_request_error' } }))
  }, { enroll: false })
  open.push(h)
  await h.create('sec-words')
  const { finish } = await streamCall(h.ctx, 'sec-words', { text: 'hello' })
  if (finish?.reason.kind !== 'error') throw new Error('expected an error, got ' + finish?.reason.kind)
  return finish.reason.failure
}

describe('报错里的字', () => {
  it('对照：五万字的报错会被截断', async () => {
    const { message } = await refused('field is not valid ' + 'word '.repeat(10_000))
    expect(message).toContain('field is not valid')
    expect(message.length).toBeLessThan(900)
  })

  it('对照：最常见的终端控制符（ESC、响铃）进不了对话文字', async () => {
    const { message } = await refused(`field is not valid ${ESC}[2J${ESC}]0;title${BEL}`)
    expect(message).toContain('field is not valid')
    expect(named(message)).toEqual([])
  })

  it('少见的终端控制符、改变方向的符号和看不见的字，也不该进对话文字', async () => {
    const { message } = await refused(`field is not valid ${CSI}31m ${FLIP}txt.exe ${ISOLATE}part ${ZERO_WIDTH}end`)
    expect(message).toContain('field is not valid')
    expect(named(message).join(' ')).toBe('')
  })

  it('被看不见的字隔开的 Key，去掉以后不能又拼起来', () => {
    const { message } = safeFailure(refusal('bad key ' + KEY.match(/.{1,5}/g)!.join(ZERO_WIDTH)), [KEY])
    expect(message).toContain('bad key ')
    expect(message.replace(HIDDEN, '')).not.toContain(KEY)
    expect(message.replace(HIDDEN, '')).toContain('***')
  })

  /** 组合 emoji 和波斯文靠不占宽度的连接符写成，英格兰旗靠一串看不见的标签：都是正文，不能当“看不见的字”删掉。 */
  const KEPT = {
    中文: '第 3 行写错了：字段「模型」不能为空，请检查。',
    代码的换行和制表符: 'if (a < b) {\n\treturn "好"\r\n\t}\n',
    'emoji': '👍 ❤️ 👋🏽 🇨🇳 👨‍👩‍👧 🏴󠁧󠁢󠁥󠁮󠁧󠁿',
    别的文字: 'می‌خواهم · café · Ünïcödé · 한국어 · ไทย',
  }
  it.each(Object.entries(KEPT))('%s原样留着', (_what, text) => {
    expect(safeFailure(refusal(`line 3: ${text} (end)`)).message).toContain(`line 3: ${text} (end)`)
  })
  it('中文和 emoji 走完真实入口也原样留着', async () => {
    const { message } = await refused(KEPT.中文 + KEPT.emoji)
    expect(message).toContain(KEPT.中文 + KEPT.emoji)
  })
})

describe('响应头里的请求编号', () => {
  it('太长的截短', async () => {
    const failure = await refused('field is not valid', { 'x-request-id': 'r'.repeat(6_000) })
    expect(String(failure.requestId ?? '').length).toBeLessThanOrEqual(200)
    expect(String(failure.requestId ?? '')).toMatch(/^r{20,}$/)
  })
  it('按停止时也截短：别的字都没变，也不能原样放行', () => {
    const { requestId } = safeFailure({ code: 'ABORTED', message: 'stopped', requestId: 'r'.repeat(6_000) } as Failure)
    expect(String(requestId).length).toBeLessThanOrEqual(200)
  })
  it('里面有自己的 Key 就打码', () => {
    expect(JSON.stringify(safeFailure(refusal('no', { requestId: `id-${KEY}` }), [KEY]))).not.toContain(KEY)
  })
  it.each([['req', '011CSHoEeqs5C35K2UU'].join('_'), '0b0a1f2e-3c4d-4e5f-8a9b-0c1d2e3f4a5b', '8f2a1b3c4d5e6f70-EWR'])('平常的编号一个字不变：%s', (id) => {
    expect(safeFailure(refusal('no', { requestId: id }), [KEY]).requestId).toBe(id)
  })
  it('没有编号时不会多出一个空的', () => {
    expect('requestId' in safeFailure(refusal('no'), [KEY])).toBe(false)
  })
})
