/** 同一种毛病一个词：面板上的标签、对话报错括号里的原因、线路停着的说明、请求记录里的原因。 */
import { expect, it } from 'vitest'
import { WORDS, type HealthCode } from '../../../subscription/client-health.ts'
import { refusalName } from '../../../subscription/client-live.tsx'
import type { LiveRefusalReason } from '../../../subscription/contracts.ts'
import { noLineError, PAUSED, type LineTrouble } from '../../../subscription/failures.ts'

const SAME: Readonly<Record<LineTrouble, readonly [HealthCode, LiveRefusalReason]>> = {
  auth: ['key', 'auth'], login: ['signin', 'auth'], billing: ['balance', 'billing'], permission: ['permission', 'permission'], region: ['permission', 'region'], model: ['model', 'model'],
  quota: ['quota', 'quota'], rate: ['rate', 'rate'], fault: ['fault', 'upstream'],
}

it.each(Object.entries(SAME) as [LineTrouble, (typeof SAME)[LineTrouble]][])('%s：面板、对话、请求记录是同一个词', (kind, [code, refused]) => {
  const { word } = WORDS[code]
  expect(noLineError({ lines: 2, full: 1, out: [kind] }).message).toContain(`暂时用不了（${word}）`)
  expect(refusalName(refused, kind === 'login' ? 'deepseek-account' : 'deepseek')).toBe(word)
  if (kind in PAUSED) expect(PAUSED[kind as keyof typeof PAUSED]).toMatch(new RegExp(`^${word}：`))
})
