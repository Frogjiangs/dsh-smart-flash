import { copyFileSync, existsSync, readFileSync, renameSync, truncateSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { waitLine } from '../../../subscription/client-home.tsx'
import { asLiveView } from '../../../subscription/client-live-helpers.ts'
import { setLocale, resetLocaleForTests } from '../../../subscription/client-i18n.ts'
import { PAID_STEPS_FILE, openPaidStepsFile, paidSteps, paidStepState } from '../../../subscription/paid-steps.ts'
import { SEC, world, type World } from '../service/seat-decision-rig.ts'

const worlds: World[] = []
const locks: DatabaseSync[] = []
afterEach(async () => {
  resetLocaleForTests()
  for (const lock of locks.splice(0)) lock.close()
  for (const w of worlds.splice(0)) await w.close()
})

async function overlap(go = 0, warm = false, paid = false) {
  const w = await world({ lines: go ? { pay: 1, go } : { pay: 1 } })
  worlds.push(w)
  const dir = join(w.home, 'state', 'smart-flash-subscriptions')
  const file = join(dir, PAID_STEPS_FILE)
  const writer = openPaidStepsFile(dir)
  const seat = go ? await w.hold('other', 'go') : undefined
  writer.add('earlier', 'sent')
  if (paid) writer.add('chat', 'message')
  if (warm) expect(paidStepState(paidSteps(dir), 'chat', 'message')).toBe('clear')
  await w.pick('chat', 'official')
  const peer = new DatabaseSync(file + '.lock')
  locks.push(peer)
  peer.exec('BEGIN EXCLUSIVE')
  const job = await w.say('chat', 'message')
  expect(w.paid()).toBe(0)
  return { w, dir, file, writer, job, seat, release: () => peer.exec('COMMIT') }
}

it.each([0, 50, 250, 400])('waits for a writer for %d ms, then sends just once after checking the record', async ms => {
  const { w, job, release, dir } = await overlap()
  await w.pass(ms)
  expect(w.paid()).toBe(0)
  release()
  await w.pass(SEC)
  expect(w.paid()).toBe(1)
  await w.last('chat').ok()
  expect(job.end).toBe('stop')
  const reader = openPaidStepsFile(dir)
  expect(paidStepState(reader, 'chat', 'message')).toBe('marked')
  expect(paidStepState(reader, 'earlier', 'sent')).toBe('marked')
})

it.each(['other window paid', 'journal lost', 'cancel', 'unload'] as const)('does not send when the lock clears after %s', async change => {
  const { w, file, writer, job, release } = await overlap()
  await w.pass(40)
  if (change === 'cancel') await job.stop()
  if (change === 'unload') await w.unload()
  release()
  if (change === 'other window paid') writer.add('chat', 'message')
  if (change === 'journal lost') truncateSync(file)
  const bytes = readFileSync(file)
  await w.pass(SEC)
  expect(w.posts).toHaveLength(0)
  expect(readFileSync(file)).toEqual(bytes)
  if (change === 'journal lost') expect(job.text).toMatch(/无法读取本机付款记录/)
  if (change === 'other window paid') expect(job.text).not.toMatch(/无法读取本机付款记录/)
  if (change === 'cancel') expect(job.end).toBe('aborted')
})

it.each(['zh', 'en'])('describes a persistent writer without recommending new file permissions (%s)', async locale => {
  vi.stubEnv('SMART_FLASH_LOCALE', locale)
  const { w, job, file, release } = await overlap()
  const before = readFileSync(file)
  await w.pass(SEC)
  expect(job.end).toBe('error')
  expect(job.text).toMatch(locale === 'zh' ? /付款记录.*(忙|占用|写入|更新)/ : /payment record is busy/i)
  expect(job.text).toMatch(locale === 'zh' ? /其他窗口.*重试/ : /other windows.*retry/i)
  expect(job.text).not.toMatch(/读取权限|换用|已经扣费|permission|already charged/i)
  release()
  await w.pass(SEC)
  expect(w.posts).toHaveLength(0)
  expect(readFileSync(file)).toEqual(before)
})

it('keeps a waiting subscription available and distinguishes an active writer from a damaged journal', async () => {
  const { w, seat, job, release } = await overlap(1)
  await w.pass(SEC)
  const view = await w.panel('chat')
  expect(view.projection?.waitDetail).toHaveProperty('paymentRecordUnavailable', true)
  for (const locale of ['zh', 'en'] as const) {
    setLocale(locale)
    const line = waitLine(asLiveView(view), Date.now(), { waitingSuppressed: false, sessionOnly: false })?.text
    expect(line).toMatch(locale === 'zh' ? /付款记录.*(忙|占用|写入|更新).*订阅/ : /payment record.*(busy|in use|updat).*subscription/i)
  }
  release()
  await seat!.ok()
  await w.last('chat').ok()
  expect(job.end).toBe('stop')
  expect(w.paid()).toBe(0)
})

it('does not block a warm reader on a competing writer while cached file metadata still matches', async () => {
  const { w, job, release } = await overlap(0, true)
  await w.pass(80)
  expect(job.running).toBe(true)
  release()
  await w.pass(SEC)
  expect(w.paid()).toBe(1)
  await w.last('chat').ok()
  expect(job.end).toBe('stop')
})

it.each([false, true])('requires the original lock after a busy read and rechecks the restored step (already paid %s)', async paid => {
  const { w, dir, file, job, release } = await overlap(0, false, paid)
  await w.pass(20)
  release()
  locks.pop()!.close()
  renameSync(file + '.lock', file + '.old-lock')
  renameSync(file, file + '.old')
  await w.pass(SEC)
  expect(w.paid()).toBe(0)
  expect(job.text).toMatch(/无法读取本机付款记录/)
  expect(() => paidSteps(dir).add('chat', 'message')).toThrow()
  expect(existsSync(file)).toBe(false)
  expect(existsSync(file + '.lock')).toBe(false)

  // Even an identical copy is not the SQLite file on which we saw a live writer.
  copyFileSync(file + '.old-lock', file + '.lock')
  copyFileSync(file + '.old', file)
  const replaced = await w.redo('chat')
  await w.pass(SEC)
  expect(replaced.text).toMatch(/无法读取本机付款记录/)
  expect(w.paid()).toBe(0)
  expect(readFileSync(file)).toEqual(readFileSync(file + '.old'))

  renameSync(file + '.old-lock', file + '.lock')
  renameSync(file + '.old', file)
  const retry = await w.redo('chat')
  await w.pass(SEC)
  expect(w.paid()).toBe(paid ? 0 : 1)
  if (!paid) await w.last('chat').ok()
  expect(retry.end).toBe(paid ? 'error' : 'stop')
  expect(retry.text ?? '').not.toMatch(/无法读取本机付款记录/)
  expect(paidStepState(openPaidStepsFile(dir), 'chat', 'message')).toBe('marked')
})
