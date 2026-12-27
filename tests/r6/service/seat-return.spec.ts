/** 还位子的两条先后。各换一次，当时的 236 份题全绿（0.4.38 拆“发一步”之前试的），所以单独写在这里：
 *   1. 先还位子，再把最后一块交给 DSH。DSH 一收到就开下一步；位子还没还，下一步会被当成“上一步还没结束”拒掉。
 *   2. 上游说完以后，先等那条连接关好（最多 1 秒）再还位子。不等的话，排着的下一个马上发出，同一个账号就多一条连接。 */
import { afterEach, describe, expect, it } from 'vitest'
import { markAgentLoopRequest, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { SEC, world, type World } from './seat-decision-rig.ts'

let w: World
afterEach(() => w.close())

const text = { type: 'text-delta', index: 0, text: 'answer' } as StreamChunk
const end = (kind: string, failure?: object) => ({ type: 'finish', reason: { kind, ...failure ? { failure } : {} } }) as StreamChunk
const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })

/** 上游怎么收的场。 */
const ENDINGS: Record<string, () => AsyncGenerator<StreamChunk>> = {
  答完: async function* () { yield text; yield end('stop') },
  要用工具: async function* () { yield text; yield end('tool-calls') },
  写满了: async function* () { yield text; yield end('max-tokens') },
  断在一半: async function* () { yield text; yield end('error', { code: 'ECONNRESET', message: 'read ECONNRESET' }) },
  没有结束就没了: async function* () { yield text },
  读着读着出错: async function* () { yield text; throw Error('socket hang up') },
  写到一半不动了: async function* () { yield text; await sleep(10 * 60 * SEC) },
  这句话它不收: async function* () { yield end('error', { code: 'HTTP_ERROR', status: 400, message: 'bad request' }) },
}

describe('先还位子，再交最后一块', () => {
  it.each(Object.keys(ENDINGS))('%s：DSH 收到最后一块就开下一步，下一步照常发出去', async how => {
    w = await world({ lines: { go: 1 }, watchdogs: true })
    let first = true
    w.wire.serve = async function* (post) {
      const ending = first ? ENDINGS[how]! : ENDINGS.答完!
      first = false
      yield* ending()
      post.open = false
    }
    // DSH 一读到最后一块就动手，不等这一步的读取收完尾，所以这里自己读，不用台子的 say。
    const request = { provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: 'me', messages: [w.message('user')] } as unknown as GenerateOptions
    markAgentLoopRequest(request)
    w.talk('me')
    let taken = -1, next: ReturnType<World['say']> | undefined
    const read = (async () => {
      const call = await w.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL })
      for await (const chunk of call.stream(request)) if (chunk.type === 'finish') { taken = w.inFlight(); next = w.say('me') }
    })()
    await w.pass(3 * 60 * SEC)
    await read
    expect(taken, '收到最后一块那一刻还占着几个位子').toBe(0)
    const job = await next!
    expect({ end: job.end, code: job.code, text: job.text }).toEqual({ end: 'stop' })
    expect(w.posts).toHaveLength(2)
  })
})

describe('先等连接关好，再还位子', () => {
  /** 账号只许一路，`me` 在答，`other` 在排。上游说完以后，连接过 `ms` 毫秒才关好。 */
  const close = async (ms: number) => {
    w = await world({ lines: { go: 1 } })
    let open = 0
    const seen = { most: 0, said: -1 }
    w.wire.serve = async function* (post) {
      seen.most = Math.max(seen.most, ++open)
      try {
        yield text
        await sleep(5 * SEC)
        if (post.who === 'me') seen.said = w.now()
        yield end('stop')
      } finally {
        post.open = false
        await sleep(post.who === 'me' ? ms : 0)
        open--
      }
    }
    await w.say('me')
    await w.say('other')
    await w.pass(60 * SEC)
    expect(w.posts.map(p => p.who)).toEqual(['me', 'other'])
    return { most: seen.most, waited: w.posts[1]!.ms - seen.said }
  }
  it('关得慢一点：排着的下一个等它关好才发，同一个账号始终只有一条连接', async () => {
    expect(await close(400)).toEqual({ most: 1, waited: 400 })
  })
  it('一直关不掉：最多等 1 秒', async () => {
    expect((await close(10 * 60 * SEC)).waited).toBe(1 * SEC)
  })
})
