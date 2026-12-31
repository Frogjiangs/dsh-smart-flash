import {afterEach,expect,it} from 'vitest'
import {world,type World} from '../service/seat-decision-rig.ts'

type Window = 127_999 | 128_000 | 'unknown'
type ModelInfo = { context?: { contextWindow?: number } }

let desk: World | undefined
let pendingWindowRead: ((window: Window) => void) | undefined
afterEach(async () => {
  if (pendingWindowRead) {
    pendingWindowRead(127_999)
    await desk?.pass()
    pendingWindowRead = undefined
  }
  await desk?.close()
  desk = undefined
})

async function open(balance: 'never' | 'closed' | 'enabled' = 'enabled', alternate = false) {
  const go = { id: 'deepseek-v4.1-flash', contextWindow: 127_999, maxTokens: 65_536, modalities: ['text'], efforts: ['high'] }
  const w = desk = await world({
    lines: { go: 1, ...alternate && { ol: 1 }, ...balance !== 'never' && { pay: 1 } },
    models: { go: [go] },
  })
  if (balance === 'closed') await w.switchOfficial(false)
  const restoreWindow = async () => {
    go.contextWindow = 128_000
    const profile = w.providers['opencode-go'] as { models: object[] }
    profile.models = [{ ...go }]
    w.ctx.emit('settings/document-updated', 'llm-pi-ai', 2)
    await w.pass()
  }
  return { w, go, restoreWindow }
}

const posts = (w: World) => w.posts.filter(post => post.who === 'chat').map(post => post.line)
const admitted = (w: World) => w.admitted.filter(post => post.who === 'chat').map(post => post.line)

function holdOfficialHeader(w: World) {
  let release: (() => void) | undefined
  w.wire.beforeGate = (who, line) => who === 'chat' && line === 'pay'
    ? new Promise<void>(resolve => { release = resolve })
    : undefined
  return async () => {
    expect(release).toBeTypeOf('function')
    w.wire.beforeGate = undefined
    release!()
    await w.pass()
  }
}

async function holdGoWindowRecheck() {
  const { w, go } = await open()
  const llm = w.ctx.llm as {
    resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<ModelInfo>
  }
  const readModel = llm.resolveModelInfo.bind(llm)
  let held = false
  llm.resolveModelInfo = async (provider, model, signal) => {
    const found = await readModel(provider, model, signal)
    if (provider !== 'opencode-go' || !w.inFlight() || held) return found
    held = true
    // This host read can remain pending after its caller has cancelled.
    return new Promise(resolve => {
      pendingWindowRead = window => {
        go.contextWindow = window === 'unknown' ? 128_000 : window
        resolve({ ...found, context: window === 'unknown' ? {} : { ...found.context, contextWindow: window } })
      }
    })
  }
  w.ctx.emit('settings/document-updated', 'llm-pi-ai', 2)
  await w.pass()
  const job = await w.say('chat')
  expect(pendingWindowRead).toBeTypeOf('function')
  expect(w.inFlight()).toBe(1)
  expect(posts(w)).toEqual([])
  return { w, job, reply: async (window: Window) => {
    pendingWindowRead!(window)
    pendingWindowRead = undefined
    await w.pass()
  } }
}

it.each([false, true])('completes an authorized automatic fallback with panel read %s', async readPanel => {
  const { w } = await open()
  const resume = readPanel ? holdOfficialHeader(w) : undefined
  const job = await w.say('chat')
  if (resume) {
    expect(posts(w)).toEqual([])
    await w.panel('chat')
    await resume()
  }
  expect(posts(w)).toEqual(['pay'])
  await w.last('chat').ok()
  await w.pass(1000)
  expect(posts(w)).toEqual(['pay'])
  expect(admitted(w)).toEqual(['pay'])
  expect(job.end).toBe('stop')
})

it.each(['never', 'closed'] as const)('sends nothing when official approval is %s', async balance => {
  const { w } = await open(balance)
  const job = await w.say('chat')
  expect(posts(w)).toEqual([])
  expect(admitted(w)).toEqual([])
  expect(job.end).toBe('error')
})

it('uses a healthy alternate subscription even with official balance enabled', async () => {
  const { w } = await open('enabled', true)
  const job = await w.say('chat')
  expect(posts(w)).toEqual(['ol'])
  await w.last('chat').ok()
  expect(admitted(w)).toEqual(['ol'])
  expect(job.end).toBe('stop')
})

it.each(['restore subscription', 'close balance'] as const)('uses the settings at the official header gate after %s', async change => {
  const { w, restoreWindow } = await open()
  const resume = holdOfficialHeader(w)
  const job = await w.say('chat')
  expect(posts(w)).toEqual([])
  if (change === 'restore subscription') await restoreWindow()
  else await w.switchOfficial(false)
  await resume()
  if (change === 'restore subscription') {
    expect(posts(w)).toEqual(['go'])
    await w.last('chat').ok()
    expect(admitted(w)).toEqual(['go'])
    expect(job.end).toBe('stop')
  } else {
    expect(posts(w)).toEqual([])
    expect(admitted(w)).toEqual([])
    expect(job.end).toBe('error')
  }
})

it('reuses the official seat after cancellation while the model read is still pending', async () => {
  const { w, job, reply } = await holdGoWindowRecheck()
  await job.stop()
  expect(job.end).toBe('aborted')
  expect(w.inFlight()).toBe(0)
  expect(posts(w)).toEqual([])
  expect(admitted(w)).toEqual([])

  await w.pick('next', 'official')
  const next = await w.say('next')
  expect(w.last('next').line).toBe('pay')
  await w.last('next').ok()
  expect(next.end).toBe('stop')

  await reply(127_999)
  expect(w.posts.map(({ who, line }) => [who, line])).toEqual([['next', 'pay']])
  expect(admitted(w)).toEqual([])
  expect(w.inFlight()).toBe(0)
})

it.each([128_000, 'unknown'] as const)('uses the subscription when the window recheck returns %s', async window => {
  const { w, job, reply } = await holdGoWindowRecheck()
  await reply(window)
  expect(posts(w)).toEqual(['go'])
  await w.last('chat').ok()
  expect(posts(w)).toEqual(['go'])
  expect(admitted(w)).toEqual(['go'])
  expect(job.end).toBe('stop')
  expect(w.inFlight()).toBe(0)
})
