/** 别的模型出错，不连累同一个账号上的 Flash 1214：只有密钥无效、限流、额度用完算整个账号的。（题出自独立复核。） */
import { afterEach, expect, it } from 'vitest'
import { MIN, SEC, groupOf, type World } from '../service/seat-decision-rig.ts'
import { GLM, having, open } from './accounts.ts'

let w: World | undefined
afterEach(async () => { await w?.close(); w = undefined })
const GO = ['go', 'go2', 'go3'] as const
const quiet = async (w: World) => { for (const j of w.jobs) if (j.running) await j.stop(); expect(w.inFlight()).toBe(0) }

it.each([500, 404, 403, '断在半路', '一直不出字', '连不上'] as const)('GLM-5.3 在三个 Go 上都 %s：Flash 照常走这三个账号，一毫秒不多等', async how => {
  const x = w = await open({ lines: { go: 2, go2: 2, go3: 2 }, models: having(GO, GLM), watchdogs: true }, GLM)
  for (let wave = 0; wave < 2; wave++) {
    for (let i = 0; i < 3; i++) await x.say(`busy${wave}${i}`)
    for (let i = 0; i < 3; i++) { x.use(`bad${wave}${i}`, GLM); await x.say(`bad${wave}${i}`) }
    const bad = x.posts.filter(p => p.open && p.who.startsWith('bad' + wave))
    expect(bad.map(p => p.line).sort()).toEqual(GO)
    for (const p of x.posts) if (p.open && p.who.startsWith('busy')) await p.part()
    if (how === '一直不出字') await x.pass(46 * SEC)
    else for (const p of bad) await (how === '断在半路' ? p.cut() : how === '连不上' ? p.drop() : p.refuse(how))
    expect(bad.every(p => !p.open)).toBe(true)
    for (let i = 0; i < 3; i++) await x.last(`busy${wave}${i}`).ok()
    const from = x.now(), n = x.posts.length
    for (let i = 0; i < 6; i++) await x.say(`flash${wave}${i}`)
    expect(x.posts.slice(n).map(p => [p.line, p.ms - from]).sort()).toEqual(GO.flatMap(l => [[l, 0], [l, 0]]))
    for (let i = 0; i < 6; i++) await x.last(`flash${wave}${i}`).ok()
    await quiet(x)
    if (wave === 0) { await x.pass(2 * MIN); await x.rpc({ kind: 'refresh' }) }
  }
})

it.each([401, 429, '额度用完'] as const)('GLM-5.3 被回 %s：这是账号的事，Flash 也先不走这个账号', async how => {
  const x = w = await open({ lines: { go: 1, ol: 1 }, models: having(['go'], GLM) }, GLM)
  x.use('g', GLM)
  await x.say('g')
  await x.last('g').refuse(how === 401 ? 401 : 429, { quota: how === '额度用完', after: 60 })
  expect((await x.panel('panel')).accounts?.find(a => a.group === groupOf('go'))?.usable).toBe(false)
  await x.say('f')
  expect(x.last('f').line).toBe('ol')
  await x.last('f').ok()
  await quiet(x)
})
