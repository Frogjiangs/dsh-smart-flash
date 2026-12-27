/** H05 · H12 suspicion: a reasoning-translation plugin sends another request on the same model and the
 * same Session while a Flash reply is streaming. The real rc.2 plugin (dsh-experimental-translator) uses
 * deepseek-account/deepseek-official `deepseek-flash`, no sessionId, from a Client RPC; this file builds
 * the worst cases on purpose: same logical model (with/without purpose) or the same physical route, same
 * Session, started from a fresh context, from inside the reply's own stream, or after the reply ended. */
import { appendFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../../subscription/contracts.ts'
import { LIVE_CODES } from '../../../../subscription/failures.ts'
import { FakeRouter, GO, adapterHost, sse, type WireCall } from '../../history/fixture.ts'

const log = (...parts: unknown[]) => appendFileSync(new URL('../../../../../tmp/0216/H05/outcomes.log', import.meta.url),
  parts.map(p => typeof p === 'string' ? p : JSON.stringify(p)).join(' ') + '\n')
const SESSION = 'f02-session'
const MARK = 'H05-TRANSLATE'

/** Main reply: reasoning now; answer, stop and usage only after `release` (or 3 s). */
function slowMain(model: string, release: Promise<void>, drop = false): Response {
  const enc = new TextEncoder()
  const frame = (o: object) => enc.encode(`data: ${JSON.stringify(o)}\n\n`)
  const base = { id: 'h05-main', object: 'chat.completion.chunk', created: 1, model }
  let step = 0
  return new Response(new ReadableStream<Uint8Array>({
    async pull(c) {
      if (step === 0) { step++; c.enqueue(frame({ ...base, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'main thinking' }, finish_reason: null }] })); return }
      if (step === 1) {
        step++
        await Promise.race([release, new Promise(resolve => setTimeout(resolve, 3000))])
        if (drop) { c.error(new TypeError('terminated')); return }
        c.enqueue(frame({ ...base, choices: [{ index: 0, delta: { content: 'main answer' }, finish_reason: null }] }))
        return
      }
      if (step === 2) {
        step++
        c.enqueue(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 9, total_tokens: 59 } }))
        c.enqueue(enc.encode('data: [DONE]\n\n'))
        c.close()
      }
    },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
}

type Target = 'logical+purpose' | 'logical' | 'native-same-route' | 'native-no-session'
type Trigger = 'fresh-context' | 'inside-stream' | 'after-end'

const summary = (chunks: readonly StreamChunk[]) => {
  const finish = chunks.at(-1)
  return {
    kind: finish?.type === 'finish' ? finish.reason.kind : finish?.type,
    failure: finish?.type === 'finish' && 'failure' in finish.reason ? finish.reason.failure : undefined,
    text: chunks.filter((c): c is Extract<StreamChunk, { type: 'text-delta' }> => c.type === 'text-delta').map(c => c.text).join(''),
  }
}

async function scenario(target: Target, trigger: Trigger, drop = false) {
  let release!: () => void
  const released = new Promise<void>(resolve => { release = resolve })
  let onWire!: () => void
  const mainOnWire = new Promise<void>(resolve => { onWire = resolve })
  const reply = (call: WireCall) => {
    if (JSON.stringify(call.body.messages).includes(MARK))
      return sse(call.body.model, [{ delta: { role: 'assistant', content: '译文' } }, { delta: {}, finish: 'stop' }], { prompt: 7, completion: 2 })
    onWire()
    return slowMain(call.body.model, released, drop)
  }
  const host = await adapterHost(reply, new FakeRouter(FakeRouter.honoring('go')))
  const translate = async (): Promise<StreamChunk[]> => {
    const messages = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `${MARK}: main thinking` }] })]
    const request = target === 'native-same-route'
      ? { provider: GO.provider, model: GO.model, sessionId: SessionId(SESSION), messages }
      : target === 'native-no-session'
      // The real rc.2 translator's shape: a native call, no sessionId, no purpose.
      ? { provider: GO.provider, model: GO.model, messages }
      : { provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId(SESSION), messages, ...target === 'logical+purpose' ? { purpose: 'cot-translation' } : {} }
    const chunks: StreamChunk[] = []
    try {
      for await (const chunk of host.ctx.llm.stream(request as unknown as GenerateOptions)) chunks.push(chunk)
    } catch (error) {
      chunks.push({ type: 'finish', reason: { kind: 'error', failure: { code: 'THROWN', message: String(error) } } } as StreamChunk)
    }
    return chunks
  }
  let translation: Promise<StreamChunk[]> | undefined
  // A plugin loaded after Smart Flash: it sees the physical stream of the main reply.
  if (trigger !== 'fresh-context') host.ctx.on('llm/stream', (options, next) => {
    if (options.provider === LIVE_PROVIDER || JSON.stringify(options.messages).includes(MARK)) return next()
    return (async function* () {
      for await (const chunk of next()) {
        if (chunk.type === 'reasoning-delta' && trigger === 'inside-stream' && translation === undefined) {
          translation = translate()
          await translation
          release()
        }
        if (chunk.type === 'finish' && trigger === 'after-end' && translation === undefined) {
          translation = new Promise(resolve => setTimeout(() => resolve(translate()), 50))
        }
        yield chunk
      }
    })()
  })
  try {
    const main = host.run({ messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'H05 main prompt' }] })] })
    if (trigger === 'fresh-context') {
      await mainOnWire
      translation = translate()
      await translation
      release()
    } else if (trigger === 'after-end') {
      release()
    }
    const mainChunks = await main
    const translated = await translation
    const outcome = {
      main: summary(mainChunks),
      mainUsage: mainChunks.filter(c => c.type === 'usage').map(c => (c as { usage: unknown }).usage),
      translation: translated === undefined ? undefined : summary(translated),
      acquires: host.router.calls.map(c => ({ argc: c.argc, purpose: c.purpose })),
      leases: host.router.finished.map(f => ({ id: f.endpointId, state: f.result.state, input: f.result.usage?.inputTokens, output: f.result.usage?.outputTokens })),
      wire: host.wire.calls.length,
    }
    log('H05-7', target, trigger, drop ? 'main-drops' : '', outcome)
    return outcome
  } finally {
    release()
    await host.close()
  }
}

describe('H05-7 a translation request on the same model and Session during a Flash reply', () => {
  const targets: Target[] = ['logical+purpose', 'logical', 'native-same-route', 'native-no-session']
  const triggers: Trigger[] = ['fresh-context', 'inside-stream', 'after-end']
  it.each(targets.flatMap(t => triggers.map(g => [t, g] as const)))('%s, %s', async (target, trigger) => {
    const o = await scenario(target, trigger)
    // The main reply is neither blocked nor replaced.
    expect(o.main).toEqual({ kind: 'stop', failure: undefined, text: 'main answer' })
    expect(o.mainUsage).toEqual([{ inputTokens: 50, outputTokens: 9, totalTokens: 59 }])
    // The translation is its own request: answered, never refused as the reply's resend.
    expect(o.translation).toEqual({ kind: 'stop', failure: undefined, text: '译文' })
    expect(o.wire).toBe(2)
    // Its own lease and receipt: the main lease ends once, ok, with the main usage only.
    const main = o.leases.find(l => l.input === 50)
    expect(main).toMatchObject({ state: 'ok', output: 9 })
    expect(o.leases.length).toBe(o.acquires.length)
    if (target !== 'native-same-route' && target !== 'native-no-session') {
      expect(o.acquires).toHaveLength(2)
      expect(o.leases.find(l => l.input === 7)).toMatchObject({ state: 'ok', output: 2 })
      expect(o.acquires[1]).toEqual(target === 'logical+purpose' ? { argc: 5, purpose: 'cot-translation' } : { argc: 3, purpose: undefined })
    } else {
      expect(o.acquires).toHaveLength(1)
    }
  })
})

describe('H05-7b the main reply fails after a same-route translation started inside its stream', () => {
  it('the user sees the main reply\'s own failure, not the translation\'s refusal', async () => {
    const o = await scenario('native-same-route', 'inside-stream', true)
    expect(o.main.kind).toBe('error')
    expect(JSON.stringify(o.main.failure)).not.toContain('second send')
    // 0.3.0 (lite/a DESIGN「已经出过字又断开 → BROKEN，交给 DSH 重做」): the main reply's own mid-stream drop
    // is wrapped as SMART_FLASH_LIVE_BROKEN so DSH LIVE_RETRY_POLICY may redo the step; it is still the main
    // reply's own failure, never the translation's outcome, and nothing was sent twice.
    expect(o.main.failure).toMatchObject({ code: LIVE_CODES.BROKEN })
    expect(o.translation?.kind).not.toBe('error')
    expect(o.wire).toBe(2)
  })
})
