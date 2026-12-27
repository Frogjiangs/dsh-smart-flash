/** 状态目录里的小设置文件，逐个看四样：写出去的字节、更新的版本写的文件动不动、写不进去时开关还灵不灵、有没有留下半个文件。
 * 字节是 0.4.24 写出来的样子，它是退回目标：不要跟着新版改。空的和写到一半的见 upgrade-0424.spec.ts。
 * 真实插件入口、本地假上游、模拟时钟，台子见 seat-decision-rig.ts。 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { world, type World } from './seat-decision-rig.ts'

const homes: string[] = [], open: World[] = []
afterEach(async () => {
  for (const w of open.splice(0)) await w.close(true)
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 })
})
const dir = (home: string) => join(home, 'state', 'smart-flash-subscriptions')
const text = (home: string, name: string) => readFileSync(join(dir(home), name), 'utf8')
const names = (home: string) => readdirSync(dir(home))
async function start(seed: (at: string) => void = () => {}): Promise<{ home: string; w: World }> {
  const home = mkdtempSync(join(tmpdir(), 'sf-settings-'))
  homes.push(home)
  mkdirSync(dir(home), { recursive: true })
  seed(dir(home))
  const w = await world({ home, lines: {} })
  open.push(w)
  return { home, w }
}
/** 面板上每个会存盘的设置动一次；回来的是每个命令说了什么。 */
async function changeAll(w: World): Promise<Record<string, string>> {
  const said: Record<string, string> = {}
  const go = (await w.rpc({ kind: 'read' })).endpointPlan.groups.find(g => g.route === 'go')!.id
  for (const command of [
    { kind: 'setKeepAwake', enabled: false }, { kind: 'setCompactionPreset', preset: 'full' },
    { kind: 'setMonthlyResetDay', groupId: go, monthlyResetDay: 5 }, { kind: 'setTotalLimit', limit: 3 }, { kind: 'setSharePolicy', policy: { mode: 'order', order: [go] } },
  ] as const) said[command.kind] = await w.rpc(command as never).then(v => (v as { message?: string }).message ?? '', (e: Error) => `拒绝：${e.message}`)
  return said
}
/** 开关都生效了，不管存没存上。 */
async function inForce(w: World) {
  const v = await w.rpc({ kind: 'read' })
  return [v.keepAwake?.enabled, v.compaction?.preset, v.endpointPlan.groups.find(g => g.route === 'go')!.monthlyResetDay, v.capacity?.userTotalLimit ?? 3, v.sharePolicy?.mode]
}
const pretty = (v: unknown) => JSON.stringify(v, null, 2)

it('写出去的字节和 0.4.24 一样', async () => {
  const { home, w } = await start()
  expect(Object.values(await changeAll(w)).filter(Boolean)).toEqual([])
  expect(await inForce(w)).toEqual([false, 'full', 5, 3, 'order'])
  expect(text(home, 'keep-awake.json')).toBe(pretty({ version: 1, enabled: false }))
  expect(text(home, 'compaction-preset.json')).toBe('{"preset":"full"}')
  expect(text(home, 'endpoints.monthly-resets.json')).toBe(pretty({ version: 1, groups: { 'go-main': 5 } }))
  expect(text(home, 'limit-modes.json')).toBe(pretty({ version: 1, groups: {}, endpoints: {}, totalLimit: 3 }))
  const share = JSON.parse(text(home, 'share-policy.json')) as Record<string, unknown>
  expect([text(home, 'share-policy.json'), Object.keys(share)]).toEqual([pretty(share), ['version', 'mode', 'weights', 'order', 'counts', 'countsSince']])
  await w.rpc({ kind: 'pick', value: 'go' })
  const picks = JSON.parse(text(home, 'picks.json')) as Record<string, unknown>
  expect([text(home, 'picks.json'), Object.keys(picks), picks.version]).toEqual([JSON.stringify(picks), ['version', 'picks'], 1])
  // 桥接器读这一份。
  const mark = JSON.parse(text(home, 'activation.json')) as Record<string, unknown>
  expect(text(home, 'activation.json')).toBe(JSON.stringify(mark))
  expect(Object.keys(mark)).toEqual(['version', 'pid', 'at', 'mode', 'phase', 'registered', 'panel', 'admitted'])
  expect([mark.pid, mark.mode, mark.registered]).toEqual([process.pid, 'subscription', true])
  await w.unload()
  expect(JSON.parse(text(home, 'activation.json'))).toMatchObject({ phase: 'closed', registered: true })
  expect(names(home).filter(n => n.includes('.tmp'))).toEqual([])
})

it('更新的版本写的文件一个字节不动，我们的写在旁边的 .v1.json，下次从那里读回', async () => {
  const later: Record<string, object> = {
    'keep-awake.json': { version: 2, enabled: true, later: 1 }, 'endpoints.monthly-resets.json': { version: 2, groups: { 'go-main': 9 }, later: 1 },
    'limit-modes.json': { version: 2, later: 1 }, 'share-policy.json': { version: 2, later: 1 }, 'picks.json': { version: 2, later: 1 },
  }
  const { home, w } = await start(at => { for (const [name, body] of Object.entries(later)) writeFileSync(join(at, name), pretty(body)) })
  expect((await inForce(w)).slice(0, 1), '不认识的版本：当没设过').toEqual([true])
  await changeAll(w)
  await w.rpc({ kind: 'pick', value: 'go' })
  await w.unload()
  for (const [name, body] of Object.entries(later)) {
    expect([name, text(home, name)]).toEqual([name, pretty(body)])
    expect([name, JSON.parse(text(home, name.replace('.json', '.v1.json'))).version]).toEqual([name, 1])
  }
  const again = await world({ home, lines: {} })
  open.push(again)
  expect(await inForce(again)).toEqual([false, 'full', 5, 3, 'order'])
})

it('写不进去：开关照样生效，该说的说一声，不留半个文件', async () => {
  // 同名的文件夹占着位置：改名过去一定失败，Windows 和 Linux 都一样。
  const blocked = ['keep-awake.json', 'compaction-preset.json', 'endpoints.monthly-resets.json', 'limit-modes.json', 'share-policy.json', 'activation.json', 'differences.json']
  const { home, w } = await start(at => { for (const name of blocked) mkdirSync(join(at, name)) })
  const before = await inForce(w)
  const said = await changeAll(w)
  // 这两样没存上就不改，面板上还是原来那样。
  const refused = '拒绝：设置没存上：磁盘写不进去。请稍后再点一次'
  expect([said.setCompactionPreset, said.setSharePolicy]).toEqual([refused, refused])
  expect(said).toMatchObject({ setKeepAwake: '', setMonthlyResetDay: '', setTotalLimit: '' })
  expect(await inForce(w)).toEqual([false, before[1], 5, 3, before[4]])
  await w.say('a')
  expect(w.posts).toHaveLength(1)
  expect(await w.afterStop()).toEqual([])
  await w.unload()
  expect(names(home).filter(n => n.includes('.tmp'))).toEqual([])
})
