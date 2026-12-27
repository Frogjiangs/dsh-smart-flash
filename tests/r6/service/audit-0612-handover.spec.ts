/** 0.6.12 回归测试：一家 400/413/422 拒收且另一家订阅满载/额度用完/暂停时，如实说明双侧原因且不污染公开错误码。 */
import { afterEach, describe, expect, it } from 'vitest'
import { publicFailureCode } from '../../../subscription/failures.ts'
import { MIN, SEC, world, type World } from './seat-decision-rig.ts'

let w: World | undefined
afterEach(async () => { await w?.close(); w = undefined })

const PLAIN_QUOTE = '服务商原文：'
function checkPlain(text: string): void {
  const [ours, ...quoted] = text.split(PLAIN_QUOTE)
  expect(quoted.length, text).toBeLessThanOrEqual(1)
  expect(ours, text).toMatch(/^(?:[\p{Script=Han}\d]|DeepSeek 官方)/u)
  expect(ours!.split('。').filter(Boolean).length, `最多两句：${text}`).toBeLessThanOrEqual(2)
  expect(ours, text).toMatch(/。$/)
  expect(ours!.replace(/DSH|API 密钥|DeepSeek|OpenCode Go|Ollama Cloud|\/compact/g, ''), text).not.toMatch(/[A-Za-z]{2,}/)
  expect(ours, text).not.toMatch(/上游|宿主|路由|席位|额度组|都在歇|掐断/)
}

describe('0.6.12 一家 400 拒收、别家接不住时如实说明原因', () => {
  it('另一家一直满着等满两分钟：写明这家拒收且另外 1 条满载没能换过去', async () => {
    w = await world({ lines: { go: 1, ol: 1 } })
    await w.settle('me', 'go')
    const x = await w.hold('x', 'ol')
    w.zero()
    const job = await w.say('me')
    await w.last('me').refuse(400)
    await w.pass(2 * MIN + SEC)
    expect(job.end).toBe('error')
    expect(job.text).toBe('这家服务商没接受这个请求；另外 1 条线路满了，没能换过去。请稍后再发，或改一改内容再发。服务商原文：fixture refusal')
    checkPlain(job.text!)
    await x.ok()
    expect(await w.afterStop()).toEqual([])
  })

  it('另一家额度用完且知晓恢复时间：当场告知双侧原因和恢复时间，且不污染公开码', async () => {
    w = await world({ lines: { go: 1, ol: 1 } })
    await w.settle('me', 'ol')
    w.readings.go.spent = { back: Date.now() + 30 * MIN }
    await w.rpc({ kind: 'refresh' })
    w.zero()
    const job = await w.say('me')
    await w.last('me').refuse(400)
    expect(job.end).toBe('error')
    expect(job.text).toMatch(/^这家服务商没接受这个请求；另外 1 条线路的额度用完了，约 \d{2}:\d{2} 恢复。请到时再发，或改一改内容再发。服务商原文：fixture refusal$/)
    checkPlain(job.text!)
    expect(publicFailureCode({ code: job.code!, status: 400, message: job.text! })).toBeUndefined()
    expect(await w.afterStop()).toEqual([])
  })

  it('另一家因密钥无效暂停：当场写明这家拒收且另外 1 条密钥无效', async () => {
    w = await world({ lines: { go: 1, ol: 1 } })
    await w.settle('me', 'go')
    await w.pick('other', 'ollama')
    const bad = await w.say('other')
    await w.last('other').refuse(401)
    await w.last('other').ok()
    expect(bad.end).toBe('stop')
    w.zero()
    const job = await w.say('me')
    await w.last('me').refuse(400)
    expect(job.end).toBe('error')
    expect(job.text).toBe('这家服务商没接受这个请求；另外 1 条线路暂时用不了（密钥无效）。请到 DSH「设置 → 模型」核对密钥，改好后再发一次，或改一改内容再发。服务商原文：fixture refusal')
    checkPlain(job.text!)
    expect(await w.afterStop()).toEqual([])
  })

  it('同家另一账号因故障在歇、另一家满着：不把同家故障账号算进「另有 1 条」', async () => {
    w = await world({ lines: { go: 1, go2: 1, ol: 1 } })
    await w.settle('me', 'go')
    // 让 go2 歇一会儿（503 故障）
    await w.settle('other', 'go2')
    const fail = await w.say('other')
    await w.last('other').refuse(503)
    await w.last('other').ok()
    expect(fail.end).toBe('stop')
    const x = await w.hold('x', 'ol')
    w.zero()
    const job = await w.say('me')
    await w.last('me').refuse(400)
    await w.pass(2 * MIN + SEC)
    expect(job.end).toBe('error')
    expect(job.text).toBe('这家服务商没接受这个请求；另外 1 条线路满了，没能换过去。请稍后再发，或改一改内容再发。服务商原文：fixture refusal')
    await x.ok()
    expect(await w.afterStop()).toEqual([])
  })
})
