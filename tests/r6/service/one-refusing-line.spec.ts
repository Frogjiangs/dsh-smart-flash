/** 断网几分钟，没人盯着的这一步在每个账号上都失败过两次以上，接着等。网好以后，有一个账号还在报“请求太频繁”，别的都好好的。
 * 它该去好的那个，实际每分钟只试一次，次次都是拒绝它的那个：每失败一次，好的账号也被一起推后一分钟；大家都失败过，排第一的又是
 * “刚用过的那条”。来自“忙一整天”：他本人编号 130，两个子任务在四个好账号空着时各多等了 15 分钟。
 * 现在失败过的账号按先后轮着来，失败得最久的先试；贴了图时，看得见图的那几条仍在前面（0.4.36 复核甲的反例）。 */
import { afterEach, expect, it } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { MIN, SEC, world, type Post, type World } from './seat-decision-rig.ts'

let w: World | undefined
afterEach(async () => { await w?.close(); w = undefined })

it('断过网以后有一个账号一直拒绝：正在等的子任务去好的账号，不是每分钟只敲那一个', async () => {
  w = await world({ lines: { go: 2, ol: 2 } })
  w.child('kid', 'me')
  const world1 = w, job = await w.auto('kid', 'agent-message')
  const until = async (ms: number, answer: (p: Post) => Promise<void>) => {
    while (world1.now() < ms) { for (const p of world1.posts.filter(p => p.open)) await answer(p); await world1.pass(SEC) }
  }
  await until(3 * MIN, p => p.drop())
  expect(job.running).toBe(true)
  // 网好了。它刚用过的那个账号开始拒绝所有人，另一个是好的：别的对话当场答上。
  const bad = w.last('kid').line, tried = w.log('kid').length
  const other = await w.say('other')
  await until(8 * MIN, p => p.line === bad ? p.refuse(429) : p.ok())
  expect(other.end).toBe('stop')
  expect(w.log('kid').slice(tried).join('；')).toContain(bad === 'go' ? '→ol' : '→go')
  expect(job.end).toBe('stop')
}, 30 * SEC)

it('贴了图：两个账号都失败过、又同时能用时，还是先给看得见图的那个', async () => {
  w = await world({ lines: { go: 1, ol: 1 }, images: true })
  await w.settle('me', 'go')
  w.zero()
  const sent: { line: string; picture: boolean }[] = []
  w.wire.serve = async function* (post, req) {
    post.open = false
    sent.push({ line: post.line, picture: JSON.stringify(req.messages).includes('"type":"image"') })
    if (sent.length <= 5) {
      yield { type: 'finish', reason: { kind: 'error', failure: { status: 503, code: 'HTTP_ERROR', message: 'temporarily busy', providerRetryAfterMs: SEC } } } as StreamChunk
      return
    }
    yield { type: 'text-delta', index: 0, text: 'answer' } as StreamChunk
    yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
  }
  const picture = w.message('user') as { content: object[] }
  picture.content.push({ type: 'image', attachment: { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 512, width: 16, height: 16, name: 'tiny.png' } })
  const job = await w.ask('me', [...w.talk('me').history, picture])
  await w.pass(10 * SEC)
  expect(job.end).toBe('stop')
  expect(sent).toHaveLength(6)
  expect(sent.map(s => s.line)).toContain('ol')
  expect(sent.at(-1)).toEqual({ line: 'go', picture: true })
}, 30 * SEC)
