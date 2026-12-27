/** S01 · 脱敏的代价与边界：
 * - 8 路同时报错只读一次 Key（合并、并行），大报错体也是线性扫描，不会把主线程堵住；
 * - 多抹可以接受，但错误码、线路名、中文说明不能被抹掉。 */
import { describe, expect, it, vi } from 'vitest'
import { redactSecrets, safeFailure } from '../../../../subscription/failures.ts'
import { createN19Harness, findLeakedKeys, N19_KEYS, streamCall } from '../n19/_harness.ts'

const keyOf = (n: number) => `sk-live-${String(n).padStart(2, '0')}-${'Ab9_'.repeat(14)}`

describe('S01 · 脱敏的代价与边界', () => {
  it('8 large errors with 20 known keys redact in linear time', () => {
    const keys = Array.from({ length: 20 }, (_, n) => keyOf(n))
    const body = `${'upstream said: '.repeat(12_000)} key=${keys[7]} half=${keys[3]!.slice(0, 30)}`
    // This thread's CPU time, not the wall clock: on a busy machine, waiting for a core is not redaction cost.
    const started = process.threadCpuUsage()
    const outs = Array.from({ length: 8 }, () => redactSecrets(body, keys))
    const used = process.threadCpuUsage(started)
    const ms = (used.user + used.system) / 1000
    for (const out of outs) {
      expect(out).not.toContain(keys[7])
      expect(out).not.toContain(keys[3]!.slice(0, 30))
    }
    expect(ms, `8 redactions used ${Math.round(ms)} ms of CPU`).toBeLessThan(1_500)
  })

  it('keeps the error code, line names and our Chinese lead even when a key overlaps them', () => {
    // A key that begins with the line's own name, plus secret-shaped text right next to names.
    const key = 'qwen-token-plan-cn-SECRET-0123456789'
    const failure = safeFailure({
      status: 401, code: 'invalid_api_key',
      message: `「Qwen Token Plan CN」qwen-token-plan-cn: invalid_api_key for ${key}; half ${key.slice(0, 26)}; Bearer ${key}`,
    }, [key], ['qwen-token-plan-cn', 'Qwen Token Plan CN', 'deepseek-api'])
    expect(failure.code).toBe('invalid_api_key')
    expect(failure.message.startsWith('这条线路的密钥无效')).toBe(true)
    // DSH shows the code beside the message: once in the provider's own text, not again in ours.
    expect(failure.message.split('invalid_api_key')).toHaveLength(2)
    // 0.3.0 failures.ts: a keep word that itself holds part of a key shields nothing (more is hidden, never less).
    // The key here begins with the line id, so that id may go; the display name, code and lead stay.
    expect(failure.message).toContain('「Qwen Token Plan CN」')
    expect(failure.message).toContain(': invalid_api_key for ***')
    expect(failure.message).not.toContain(key)
    expect(failure.message).not.toContain('SECRET-0123456789')
    expect(failure.message).not.toContain('qwen-token-plan-cn-')
    // A line id that shares nothing with any key is still kept, right next to the secret.
    const other = 'sk-' + 'other-SECRET-9876543210'
    const kept = safeFailure({ status: 401, code: 'invalid_api_key', message: `qwen-token-plan-cn: invalid_api_key for ${other}` },
      [other], ['qwen-token-plan-cn', 'Qwen Token Plan CN', 'deepseek-api'])
    expect(kept.message).toContain('qwen-token-plan-cn: invalid_api_key for ***')
    expect(kept.message).not.toContain(other)
    expect(kept.message).not.toContain('SECRET-9876543210')
    // Model and route ids are not secret-shaped and stay.
    const plain = redactSecrets('deepseek-api/deepseek-v4.1-flash-1214 refused (code MODEL_NOT_FOUND)', [key], ['deepseek-api'])
    expect(plain).toBe('deepseek-api/deepseek-v4.1-flash-1214 refused (code MODEL_NOT_FOUND)')
  })

  it('8 parallel failures read the keys once, and none of them leaks', async () => {
    const h = await createN19Harness((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'invalid_api_key', message: `bad ${N19_KEYS.QWEN} ${'x'.repeat(50_000)}` } }))
    }, {
      // A subscription the plugin knows, set up in DSH but never added to the plan.
      providers: { 'qwen-token-plan-cn': {
        displayName: 'Qwen CN', apiKeyEnv: 'S01_KEY_NOT_ADDED', api: 'openai-completions',
        baseURL: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
        models: [{ id: 'deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }],
      } },
      credentials: { S01_KEY_NOT_ADDED: ['made', 'up', 'not', 'added', '2211'].join('-') },
    })
    try {
      const credentials = (h.ctx as unknown as { credentials: { resolve(ref: unknown): Promise<unknown> } }).credentials
      const spy = vi.spyOn(credentials, 'resolve')
      // A line that is not in the plan is never checked by routing: only the redaction reads its key.
      const reads = () => spy.mock.calls.filter(([ref]) => JSON.stringify(ref ?? '').includes('S01_KEY_NOT_ADDED')).length
      const sids = Array.from({ length: 8 }, (_, n) => `s01-par-${n}`)
      for (const sid of sids) {
        await h.create(sid)
        await h.rpc(sid, { kind: 'pick', value: 'qwen-token-plan' })
      }
      const before = reads()
      const results = await Promise.all(sids.map(sid => streamCall(h.ctx, sid, { text: 'go' })))
      for (const r of results) {
        expect(r.finish?.reason.kind).toBe('error')
        expect(findLeakedKeys(r.finish)).toEqual([])
      }
      expect(reads() - before).toBe(1)
    } finally {
      await h.close()
    }
  })
})
