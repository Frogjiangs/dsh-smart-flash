/** S01 · 上游报错回显 Key（原文、URL 编码、Base64、带 Bearer）时，用户看到的报错、视图和日志里都只剩 ***。
 * 401/402/403 用我们自己的中文开头，错误码留在 code 里，不在正文重复。 */
import { describe, expect, it } from 'vitest'
import { redactSecrets, safeFailure } from '../../../../subscription/failures.ts'
import { createN19Harness, findLeakedKeys, N19_KEYS, streamCall } from '../n19/_harness.ts'

describe('S01 · 报错脱敏', () => {
  it('redacts the key in every encoding and secret-shaped fragments', () => {
    const key = 'n19-fake-secret-qwen-key-GAMMA7733'
    const text = [key, encodeURIComponent(`${key}/x`), Buffer.from(key).toString('base64'), Buffer.from(`Bearer ${key}`).toString('base64'),
      `Bearer ${key}`, 'sk-' + 'abcdefghijklmnop1234', 'Bearer abcdefgh12345678'].join(' | ')
    const out = redactSecrets(text, [key])
    expect(out).not.toContain(key)
    expect(out).not.toContain(Buffer.from(key).toString('base64'))
    expect(out).not.toContain('sk-' + 'abcdefghijklmnop1234')
    expect(out).not.toContain('abcdefgh12345678')
    const f = safeFailure({ code: 'AUTH', status: 401, message: `rejected ${key}` }, [key])
    expect(f.message.startsWith('这条线路的密钥无效')).toBe(true)
    expect(f.code).toBe('AUTH')
    expect(f.message).not.toContain('AUTH')
    expect(f.message).not.toContain(key)
  })

  it('an Ollama key we were not told about (replaced, or its address changed, while a message was out) is still hidden', () => {
    const key = '0123456789abcdef0123456789abcdef.AbCdEfGhIjKlMnOpQrStUvWx'
    for (const text of [`This input is not valid: ${key}`, `KEY_${key}`, `{"api_key":"${key}"}`]) {
      const out = redactSecrets(text)
      for (let i = 0; i + 10 <= key.length; i++) expect(out).not.toContain(key.slice(i, i + 10))
    }
    const hash = 'sha 0123456789abcdef0123456789abcdef. Next sentence, file 0123456789abcdef0123456789abcdef.png'
    expect(redactSecrets(hash)).toBe(hash)
  })

  it('a real 401/402/403 echoing the key leaves no key in the finish error, the view or the logs', async () => {
    for (const status of [401, 402, 403] as const) {
      const key = N19_KEYS.QWEN
      const h = await createN19Harness((_req, res) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: `E${status}`, message: `rejected ${key} / ${encodeURIComponent(key)} / ${Buffer.from(key).toString('base64')} / Bearer ${key}` } }))
      })
      try {
        const sid = `s01-key-${status}`
        await h.create(sid)
        await h.rpc(sid, { kind: 'pick', value: 'qwen-token-plan' })
        const res = await streamCall(h.ctx, sid, { text: 'test' })
        expect(res.finish?.reason.kind).toBe('error')
        const message = res.finish?.reason.kind === 'error' ? res.finish.reason.failure.message : ''
        expect(message).not.toContain(Buffer.from(key).toString('base64'))
        expect(message).not.toContain(encodeURIComponent(key))
        expect(findLeakedKeys(res.finish), `${status} finish`).toEqual([])
        expect(findLeakedKeys(h.service.view(sid)), `${status} view`).toEqual([])
        expect(findLeakedKeys(h.logs), `${status} logs`).toEqual([])
        expect(/^(?:这|\d+ )条线路/.test(message), message).toBe(true)
      } finally {
        await h.close()
      }
    }
  })
})
