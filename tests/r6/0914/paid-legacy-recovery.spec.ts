import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { PAID_STEPS_FILE, openPaidStepsFile, paidStepState } from '../../../subscription/paid-steps.ts'
import { SEC, world, type World } from '../service/seat-decision-rig.ts'

let w: World | undefined
afterEach(async () => {
  await w?.close()
  w = undefined
  vi.unstubAllEnvs()
})

// An older writer removed a cancelled entry while compacting. The saved files on their own
// cannot say whether this was a cancellation or the loss of a payment.
async function shortened(subscribed: boolean) {
  const host = w = await world({ lines: subscribed ? { go: 1, pay: 1 } : { pay: 1 } })
  const dir = join(host.home, 'state', 'smart-flash-subscriptions')
  const ledger = openPaidStepsFile(dir)
  ledger.add('chat', 'earlier')
  ledger.add('another', 'hidden-marker')
  const file = join(dir, PAID_STEPS_FILE)
  const copy = () => [readFileSync(file), readFileSync(file + '.lock')]
  const [complete] = copy()
  writeFileSync(file, complete.toString().split('\n')[0] + '\n')
  const before = copy()
  const job = await host.say('chat', 'next')
  await host.pass(SEC)
  expect(copy()).toEqual(before)
  expect(paidStepState(ledger, 'chat', 'next')).toBe('unknown')
  expect(host.paid()).toBe(0)
  return { host, job, file, complete, ledger }
}

it.each(['zh', 'en'])('keeps the file set and gives recovery advice before any charge (%s)', async locale => {
  vi.stubEnv('SMART_FLASH_LOCALE', locale)
  const { host, job, file, complete, ledger } = await shortened(false)
  expect(job.end).toBe('error')
  expect(job.text).toMatch(locale === 'zh' ? /保留原文件.*锁文件/ : /keep the original file.*lock file/i)
  expect(job.text).toMatch(locale === 'zh' ? /不要.*重发/ : /do not resend/i)
  expect(job.text).not.toMatch(/hidden-marker|already charged|已经扣费|\.jsonl|switch versions/i)
  if (locale === 'en') expect(job.text).not.toMatch(/[\u4e00-\u9fff]/)
  // The exact complete copy remains available here. The user, not a timer, asks to try again.
  writeFileSync(file, complete)
  await host.pass(3 * SEC)
  expect(host.paid()).toBe(0)
  expect(paidStepState(ledger, 'chat', 'earlier')).toBe('marked')
  expect(paidStepState(ledger, 'chat', 'next')).toBe('clear')
  const again = await host.redo('chat')
  await host.pass(SEC)
  expect(host.paid()).toBe(1)
  await host.last('chat').ok()
  expect(again.end).toBe('stop')
})

it('keeps an available subscription usable when historical payments cannot be confirmed', async () => {
  const { host, job } = await shortened(true)
  expect(host.last('chat').line).toBe('go')
  await host.last('chat').ok()
  expect(job.end).toBe('stop')
  expect(host.paid()).toBe(0)
})
