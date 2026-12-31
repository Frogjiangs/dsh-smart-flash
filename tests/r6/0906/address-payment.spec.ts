import { expect, it } from 'vitest'
import { endpointOf, world, type LineId, type World } from '../service/seat-decision-rig.ts'

const subscriptions = {
  go: { route: 'go', provider: 'opencode-go' },
  ol: { route: 'ollama', provider: 'ollama-cloud' },
} as const
type Line = keyof typeof subscriptions
type Profile = { baseURL: string; models: { id: string; baseURL?: string }[] }

const SLASH = 'SUBSCRIPTION_TRAILING_SLASH'
const MODEL_URL = 'SUBSCRIPTION_MODEL_URL'
type Issue = typeof SLASH | typeof MODEL_URL

function profileOf(desk: World, line: Line): Profile {
  return desk.providers[subscriptions[line].provider] as Profile
}

async function saveProfile(desk: World, line: Line, profile: Profile) {
  desk.providers[subscriptions[line].provider] = profile
  desk.ctx.emit('settings/document-updated', 'llm-pi-ai', 2)
  await desk.pass()
}

async function breakAddress(desk: World, line: Line, issue: Issue) {
  const profile = profileOf(desk, line)
  const [selected, ...otherModels] = profile.models
  await saveProfile(desk, line, issue === SLASH
    ? { ...profile, baseURL: profile.baseURL + '//' }
    : { ...profile, models: [{ ...selected!, baseURL: 'https://wrong.invalid/' }, ...otherModels] })
}

function expectRequests(desk: World, who: string, expected: LineId[]) {
  expect(desk.admitted.filter(call => call.who === who).map(call => call.line)).toEqual(expected)
  expect(desk.posts.filter(call => call.who === who).map(call => call.line)).toEqual(expected)
}

async function replyOn(desk: World, who: string, line: LineId) {
  const job = await desk.say(who)
  expectRequests(desk, who, [line])
  await desk.last(who).ok()
  expect(job.end).toBe('stop')
  expectRequests(desk, who, [line])
}

it.each([
  { line: 'go', issue: SLASH },
  { line: 'go', issue: MODEL_URL },
  { line: 'ol', issue: SLASH },
  { line: 'ol', issue: MODEL_URL },
] as const)('blocks automatic Official spend for a saved $line line with $issue', async ({ line, issue }) => {
  const desk = await world({ lines: { [line]: 1, pay: 1 } })
  try {
    await breakAddress(desk, line, issue)
    await desk.quit()
    await desk.boot()

    const job = await desk.say('automatic')
    expectRequests(desk, 'automatic', [])
    expect(job.end).toBe('error')
    const view = await desk.panel('automatic')
    expect(view.endpoints?.find(row => row.id === endpointOf(line))?.status?.addressIssue).toBe(issue)
    expect(view).toMatchObject({ manualPaymentFor: subscriptions[line].route, manualPaymentIssue: issue })
    expect(view.autoMayBill ?? false).toBe(false)
    expect(desk.paid()).toBe(0)
  } finally {
    await desk.close()
  }
})

it('keeps explicit Official, prefers a healthy subscription, and removes the payment hold when the broken line is disabled', async () => {
  const desk = await world({ lines: { go: 1, pay: 1 } })
  try {
    await breakAddress(desk, 'go', MODEL_URL)
    await desk.pick('explicit', 'official')
    await replyOn(desk, 'explicit', 'pay')
    expect((await desk.panel('explicit')).receipts?.at(-1)?.balancePick).toBe('specified')

    await desk.edit(rows => { rows.get('ol')!.enabled = true })
    await replyOn(desk, 'healthy', 'ol')
    expect(desk.paid()).toBe(1)

    await desk.edit(rows => {
      rows.get('go')!.enabled = false
      rows.get('ol')!.enabled = false
    })
    await replyOn(desk, 'disabled', 'pay')
    const view = await desk.panel('disabled')
    expect(view.manualPaymentFor).toBeUndefined()
    expect(view.manualPaymentIssue).toBeUndefined()
    expect(view.receipts?.at(-1)?.balancePick).toBe('unavailable')
    expect(desk.paid()).toBe(2)
  } finally {
    await desk.close()
  }
})

it('uses a corrected model URL and authorizes automatic payment when that subscription is full', async () => {
  const desk = await world({ lines: { ol: 1, pay: 1 } })
  try {
    const profile = profileOf(desk, 'ol')
    await breakAddress(desk, 'ol', MODEL_URL)
    desk.talk('repair')
    expect((await desk.panel('repair')).manualPaymentIssue).toBe(MODEL_URL)
    await saveProfile(desk, 'ol', {
      ...profile,
      models: profile.models.map(model => ({ ...model, baseURL: profile.baseURL + '/' })),
    })

    await replyOn(desk, 'repair', 'ol')
    expect(desk.paid()).toBe(0)
    const holder = await desk.hold('holder', 'ol')
    await replyOn(desk, 'full', 'pay')
    expect((await desk.panel('full')).receipts?.at(-1)?.balancePick).toBe('full')
    expect(desk.paid()).toBe(1)
    await holder.ok()
  } finally {
    await desk.close()
  }
})

it('rechecks the subscription address before using a reserved automatic Official seat', async () => {
  const desk = await world({ lines: { go: 1, pay: 1 } })
  let release: (() => void) | undefined
  try {
    const holder = await desk.hold('holder', 'go')
    desk.wire.beforeGate = (who, line) => {
      if (who === 'pending' && line === 'pay' && !release) {
        return new Promise<void>(resolve => { release = resolve })
      }
    }
    const pending = await desk.say('pending')
    expect(release).toBeDefined()
    expectRequests(desk, 'pending', [])

    await breakAddress(desk, 'go', SLASH)
    release!()
    await desk.pass(250)
    expectRequests(desk, 'pending', [])
    expect(pending.end).toBe('error')
    expect(desk.paid()).toBe(0)
    await holder.ok()

    await desk.pick('explicit', 'official')
    await replyOn(desk, 'explicit', 'pay')
    expect(desk.paid()).toBe(1)
  } finally {
    release?.()
    await desk.close()
  }
})
