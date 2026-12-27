/** 安全检查 · 说明书里的文件清单靠这份题守着：把面板上的开关都动一遍，发一条成功的、一条失败的，
 * 看插件一共写了哪些文件。清单外的名字、清单外的目录、任何一个假 Key，都算红。 */
import { join, relative } from 'node:path'
import { stat } from 'node:fs/promises'
import { platform } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import type { LiveCommand } from '../../../subscription/contracts.ts'
import { createN19Harness, findLeakedKeys, readAllFilesRecursive, streamCall, writeOpenAICompletionsSSE } from '../audit/n19/_harness.ts'

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 })

const DIR = 'state/smart-flash-subscriptions/'
/** 说明书里写的那些。 */
const LISTED = [
  /^endpoints\.sqlite(-wal|-shm)?$/, /^endpoints\.monthly-resets\.json$/, /^lines\.json$/, /^share-policy\.json$/, /^limit-modes\.json$/,
  /^keep-awake\.json$/, /^compaction-preset\.json$/, /^differences\.json$/,
  /^activation\.json$/, /^picks\.json$/, /^paid-steps\.jsonl$/, /^[^/]+\.bak$/, /^logs\/run-\d{4}-\d{2}-\d{2}\.jsonl$/,
]
const open: { close(): Promise<void> }[] = []
afterEach(async () => { vi.useRealTimers(); for (const h of open.splice(0)) await h.close() })

it('写的文件都在清单里，里面没有 Key，也没有写到别的目录', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
  let fail = false
  const h = await createN19Harness((_req, res, info) => {
    if (fail) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'field is not valid', type: 'invalid_request_error' } }))
    } else {
      writeOpenAICompletionsSSE(res, String(info.body.model), [{ delta: { role: 'assistant', content: 'ok' } }, { delta: {}, finish: 'stop' }])
    }
  }, { enroll: false })
  open.push(h)
  const sid = 'sec-files'
  await h.create(sid)
  const view = await h.rpc(sid, { kind: 'read' })
  const go = view.endpointPlan.groups.find(g => g.route === 'go')!
  const commands: LiveCommand[] = [
    { kind: 'setKeepAwake', enabled: false },
    { kind: 'setSharePolicy', policy: { mode: 'order', order: [go.id] } },
    { kind: 'setLimitMode', groupId: go.id, mode: 'fixed', limit: 1 },
    { kind: 'setMonthlyResetDay', groupId: go.id, monthlyResetDay: 5 },
    { kind: 'setTotalLimit', limit: 3 },
    { kind: 'setCompactionPreset', preset: 'full' },
    { kind: 'refresh' },
  ]
  const refused: string[] = []
  for (const command of commands) {
    try { await h.rpc(sid, command) } catch (error) { refused.push(command.kind + ': ' + (error instanceof Error ? error.message : String(error))) }
  }
  expect((await streamCall(h.ctx, sid, { text: 'one' })).finish?.reason.kind).toBe('stop')
  fail = true
  expect((await streamCall(h.ctx, sid, { text: 'two' })).finish?.reason.kind).toBe('error')
  await vi.advanceTimersByTimeAsync(8_000)
  vi.useRealTimers()

  const files = await readAllFilesRecursive(h.host.home)
  const names = files.map(f => relative(h.host.home, f.path).replaceAll('\\', '/')).sort()
  const ours = names.filter(n => n.startsWith(DIR)).map(n => n.slice(DIR.length))
  expect(refused).toEqual([])
  /** 清单上这几样用过就会出现：说明书不能写不存在的文件。lines.json 要等学到东西才写，不算在内。 */
  const missing = ['endpoints.sqlite', 'endpoints.monthly-resets.json', 'share-policy.json', 'limit-modes.json',
    'keep-awake.json', 'compaction-preset.json', 'activation.json'].filter(n => !ours.includes(n))
  expect(missing.length ? `missing ${missing.join(' ')} | have ${ours.join(' ')}` : '').toBe('')
  expect(ours.some(n => n.startsWith('logs/run-'))).toBe(true)
  const dirStat = await stat(join(h.host.home, DIR))
  expect(dirStat.isDirectory()).toBe(true)
  // Windows NTFS 没有 POSIX 0o700 目录权限位，stat().mode & 0o777 恒为 666。
  if (platform() !== 'win32') expect((dirStat.mode & 0o777).toString(8)).toBe('700')
  expect(ours.filter(n => !LISTED.some(re => re.test(n)))).toEqual([])
  expect(names.filter(n => !n.startsWith(DIR) && !n.startsWith('sessions/'))).toEqual([])
  expect(files.flatMap(f => findLeakedKeys(f.content).map(hit => relative(h.host.home, f.path) + ' ' + hit))).toEqual([])
})
