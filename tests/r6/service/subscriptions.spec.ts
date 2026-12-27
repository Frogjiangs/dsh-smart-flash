import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LlmRequestPurpose, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as Flash from '../../../subscription/index.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { SUBSCRIPTIONS_UNAVAILABLE, type SubscriptionProjection } from '../../../subscription/bridge-port.ts'
import { expect, inject, it } from 'vitest'
import { GO_MODEL, OLLAMA_MODEL, hostFixture, textReply } from './host-fixture.ts'

declare module 'vitest' {
  interface ProvidedContext { r6FlashProductVersion?: string }
}

declare module '@deepseek-ai/dsh-llm' {
  interface LlmRequestPurposeMap {
    'r6-fixture-title': true
    'r6-fixture-summary': true
  }
}

async function send(ctx: Context, id: string, purpose?: LlmRequestPurpose) {
  const call = await ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
  const chunks: StreamChunk[] = []
  for await (const chunk of call.stream({
    ...call.config, purpose, sessionId: SessionId(id),
    messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture only' }] }],
  })) chunks.push(chunk)
  return chunks.at(-1)
}

async function sendFull(
  ctx: Context,
  id: string,
  options: { purpose?: LlmRequestPurpose; signal?: AbortSignal; text?: string } = {},
) {
  const call = await ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
  const chunks: StreamChunk[] = []
  let text = ''
  for await (const chunk of call.stream({
    ...call.config,
    ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    sessionId: SessionId(id),
    messages: [{ role: 'user', content: [{ type: 'text', text: options.text ?? 'fixture only' }] }],
  })) {
    if (chunk.type === 'text-delta') text += chunk.text
    chunks.push(chunk)
  }
  return { finish: chunks.at(-1), text }
}

it('starts without Bridge; v1 separates in-flight admission, settled receipts, and auxiliary calls', async () => {
  const reached = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const titled = Promise.withResolvers<void>()
  const resumeTitle = Promise.withResolvers<void>()
  const host = await hostFixture(async ({ body }, index) => {
    if (index === 1) { reached.resolve(); await resume.promise }
    if (index === 2) { titled.resolve(); await resumeTitle.promise }
    if (index > 2) throw Error('Unexpected extra model dispatch')
    return textReply(body.model)
  })
  let pending: ReturnType<typeof send> | undefined
  try {
    expect(host.ctx.get('smartFlashSubscriptions')).toBeUndefined()
    await expect(send(host.ctx, 'r6-service')).rejects.toThrow(/no adapter registered/)
    expect(host.fetched).toEqual([])
    await host.ctx.plugin(Flash)
    await host.create('r6-service')
    await host.create('r6-other')
    const service = host.ctx.get('smartFlashSubscriptions')!
    const dispatches:string[]=[]
    const stop=service.observeDispatch!('r6-service',(route,id)=>dispatches.push(route+':'+id))
    expect(service.apiVersion).toBe(1)
    const project = service.project!
    // 0.2.21: the enabled subscription routes are named, so the Bridge judges "used up" on those alone.
    expect(project('r6-service')).toEqual({
      pick: 'auto', meters: {}, lines: 5, accounts: expect.any(Array), subscriptionRoutes: ['go', 'ollama'], officialBalanceEnabled: false, officialBalanceServesT3: false,
    })
    expect(host.fetched).toEqual([])

    service.pick('r6-service', 'ollama')
    expect(service.view('r6-service').pick).toBe('ollama')
    expect(await send(host.ctx, 'r6-service')).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    const first = project('r6-service')
    const ollama = { route: 'ollama', endpointId: 'ollama-1', provider: 'ollama-cloud', model: OLLAMA_MODEL }
    expect(first.lastDispatch).toMatchObject(ollama)
    expect(first.lastReceipt).toEqual({ ...first.lastDispatch, state: 'ok', input: 12, output: 3 })
    expect(first).not.toHaveProperty('active')
    expect(service.view('r6-service').active).toBe('ollama-1')
    expect(service.owns('ollama-cloud', OLLAMA_MODEL, 'r6-service')).toBe(false)

    service.pick('r6-service', 'go')
    pending = send(host.ctx, 'r6-service')
    await Promise.race([reached.promise, pending.then(result => { throw Error(`Main call ended before its wire: ${JSON.stringify(result)}`) })])
    const go = { route: 'go', endpointId: 'go-1', provider: 'opencode-go', model: GO_MODEL }
    const during = project('r6-service')
    expect(during.active).toMatchObject(go)
    expect(during.active).toEqual(during.lastDispatch)
    expect(during.lastReceipt).toEqual(first.lastReceipt)
    expect(during.meters.go?.windows?.[0]?.percent).toBe(0)
    expect(service.owns('opencode-go', GO_MODEL, 'r6-service')).toBe(true)
    expect(service.owns('opencode-go', GO_MODEL, 'r6-other')).toBe(false)
    expect(project('r6-other')).not.toHaveProperty('lastDispatch')
    resume.resolve()
    expect(await pending).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    const main = project('r6-service')
    expect(main).not.toHaveProperty('active')
    expect(main.lastReceipt).toEqual({ ...main.lastDispatch, state: 'ok', input: 12, output: 3 })
    expect(service.view('r6-service').receipts.at(-1)).toMatchObject({ route: 'go', endpointId: 'go-1', state: 'ok', input: 12, output: 3 })

    service.pick('r6-service', 'ollama')
    pending = send(host.ctx, 'r6-service', 'r6-fixture-title')
    await Promise.race([titled.promise, pending.then(result => { throw Error(`Auxiliary call ended before its wire: ${JSON.stringify(result)}`) })])
    const duringTitle = project('r6-service')
    expect(service.view('r6-service').receipts.at(-1)).toMatchObject({auxiliary:true,route:'ollama'})
    expect(duringTitle).not.toHaveProperty('active')
    expect(duringTitle.lastReceipt).toEqual(main.lastReceipt)
    expect(dispatches).toEqual(['ollama:ollama-1','go:go-1'])
    stop()
    expect(duringTitle.auxiliary?.active).toMatchObject(ollama)
    resumeTitle.resolve()
    expect(await pending).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    const afterTitle = project('r6-service')
    expect(afterTitle.lastDispatch).toEqual(main.lastDispatch)
    expect(afterTitle.lastReceipt).toEqual(main.lastReceipt)
    expect(afterTitle.auxiliary).not.toHaveProperty('active')
    expect(afterTitle.auxiliary?.lastReceipt).toMatchObject({ ...ollama, state: 'ok', input: 12, output: 3 })
    expect(afterTitle).not.toHaveProperty('endpointPlan')
    expect(afterTitle).not.toHaveProperty('receipts')
    // Selection explanations are for this local session, never part of the connector projection.
    expect(service.view('r6-service').receipts.map(r=>r.routeReason)).toEqual(['manual','manual',undefined])
    expect(JSON.stringify(afterTitle)).not.toContain('routeReason')
    expect(service.view('r6-other').receipts).toEqual([])
    expect(host.requests.map(call => call.body.model)).toEqual([OLLAMA_MODEL, GO_MODEL, OLLAMA_MODEL])
    expect(JSON.parse(await readFile(join(host.home, 'state', 'smart-flash-subscriptions', 'activation.json'), 'utf8'))).toMatchObject({
      version: inject('r6FlashProductVersion') ?? '0.2.16', registered: true, admitted: true,
    })
  } finally {
    resume.resolve()
    resumeTitle.resolve()
    try { await pending } finally { await host.close() }
  }
})

it('refuses the final header gate when the service is withdrawn after physical preparation', async () => {
  const host = await hostFixture(() => { throw Error('No physical request is authorized') })
  try {
    const flash = host.ctx.plugin(Flash)
    await flash
    await host.create('r6-withdraw')
    const service = host.ctx.get('smartFlashSubscriptions')!
    service.pick('r6-withdraw', 'go')
    const before: { owned: boolean; view: SubscriptionProjection }[] = []
    host.hooks.beforePhysical = ({ provider, model }) => {
      before.push({ owned: service.owns(provider, model, 'r6-withdraw'), view: service.project!('r6-withdraw') })
      flash.ctx.set('smartFlashSubscriptions', undefined)
    }
    expect(await send(host.ctx, 'r6-withdraw')).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    // 0.2.18: the pick records when it changed; a caller that does not say who is left unnamed.
    // 0.2.20: lines reflects the session's selected route (pick='go' -> Go's 2 slots only).
    // lite/a: no quota read before a send, so no Go meter yet.
    expect(before).toEqual([{ owned: true, view: {
      pick: 'go', meters: expect.any(Object), picked: { at: expect.any(Number) }, lines: 2, accounts: expect.any(Array),
      subscriptionRoutes: ['go', 'ollama'], officialBalanceEnabled: false, officialBalanceServesT3: false,
    } }])
    expect(host.ctx.get('smartFlashSubscriptions')).toBeUndefined()
    expect(service.owns('opencode-go', GO_MODEL, 'r6-withdraw')).toBe(false)
    expect(() => service.view('r6-withdraw')).toThrow(SUBSCRIPTIONS_UNAVAILABLE)
    expect(() => service.pick('r6-withdraw', 'ollama')).toThrow(SUBSCRIPTIONS_UNAVAILABLE)
    expect(() => service.project!('r6-withdraw')).toThrow(SUBSCRIPTIONS_UNAVAILABLE)
    expect(await send(host.ctx, 'r6-withdraw')).toMatchObject({
      type: 'finish', reason: { kind: 'error', failure: { code: SUBSCRIPTIONS_UNAVAILABLE } },
    })
    expect(host.prepared).toHaveLength(1)
    expect(host.requests).toEqual([])
    expect(host.fetched.filter(request => request.startsWith('POST '))).toEqual([])
  } finally {
    await host.close()
  }
})


it('runs two auxiliary requests in parallel without displacing each other\'s lease or receipt', async () => {
  const aux1Reached = Promise.withResolvers<void>()
  const aux1Release = Promise.withResolvers<void>()
  const aux2Reached = Promise.withResolvers<void>()
  const aux2Release = Promise.withResolvers<void>()
  const host = await hostFixture(async ({ body }, index) => {
    if (index === 0) { aux1Reached.resolve(); await aux1Release.promise; return textReply(body.model, 'aux-one') }
    if (index === 1) { aux2Reached.resolve(); await aux2Release.promise; return textReply(body.model, 'aux-two') }
    throw Error(`Unexpected extra wire call ${index}`)
  })
  let aux1: ReturnType<typeof sendFull> | undefined
  let aux2: ReturnType<typeof sendFull> | undefined
  try {
    await host.ctx.plugin(Flash)
    await host.create('r6-aux-parallel')
    const service = host.ctx.get('smartFlashSubscriptions')!
    const ollama = { route: 'ollama', endpointId: 'ollama-1', provider: 'ollama-cloud', model: OLLAMA_MODEL }
    const go = { route: 'go', endpointId: 'go-1', provider: 'opencode-go', model: GO_MODEL }

    service.pick('r6-aux-parallel', 'ollama')
    aux1 = sendFull(host.ctx, 'r6-aux-parallel', { purpose: 'r6-fixture-title', text: 'title' })
    await Promise.race([aux1Reached.promise, aux1.then(r => { throw Error(`aux1 ended early: ${JSON.stringify(r)}`) })])

    service.pick('r6-aux-parallel', 'go')
    aux2 = sendFull(host.ctx, 'r6-aux-parallel', { purpose: 'r6-fixture-summary', text: 'summary' })
    await Promise.race([aux2Reached.promise, aux2.then(r => { throw Error(`aux2 ended early: ${JSON.stringify(r)}`) })])

    expect(host.requests).toHaveLength(2)
    expect(service.owns('ollama-cloud', OLLAMA_MODEL, 'r6-aux-parallel')).toBe(false)
    expect(service.owns('opencode-go', GO_MODEL, 'r6-aux-parallel')).toBe(false)
    const both = service.project!('r6-aux-parallel')
    expect(both).not.toHaveProperty('active')
    expect(both).not.toHaveProperty('lastDispatch')
    expect(both).not.toHaveProperty('lastReceipt')
    expect(both.auxiliary?.active).toMatchObject(go)
    expect(both.auxiliary?.lastDispatch).toMatchObject(go)
    expect(both.auxiliary).not.toHaveProperty('lastReceipt')

    // Finish aux2 first while aux1 is still running: aux1 must stay visible as active,
    // and aux2 must be recorded as the settled auxiliary receipt.
    aux2Release.resolve()
    const done2 = await aux2
    expect(done2.finish).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(done2.text).toBe('aux-two')
    const mid = service.project!('r6-aux-parallel')
    expect(mid).not.toHaveProperty('active')
    expect(mid.auxiliary?.active).toMatchObject(ollama)
    expect(mid.auxiliary?.lastDispatch).toMatchObject(go)
    expect(mid.auxiliary?.lastReceipt).toMatchObject({ ...go, state: 'ok', input: 12, output: 3 })

    // Now finish aux1: active clears and lastReceipt reflects aux1 (settled last).
    aux1Release.resolve()
    const done1 = await aux1
    expect(done1.finish).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(done1.text).toBe('aux-one')
    const after = service.project!('r6-aux-parallel')
    expect(after).not.toHaveProperty('active')
    expect(after).not.toHaveProperty('lastReceipt')
    expect(after.auxiliary).not.toHaveProperty('active')
    expect(after.auxiliary?.lastDispatch).toMatchObject(go)
    expect(after.auxiliary?.lastReceipt).toMatchObject({ ...ollama, state: 'ok', input: 12, output: 3 })
    expect(service.view('r6-aux-parallel').receipts).toEqual([
      expect.objectContaining({ endpointId: 'ollama-1', state: 'ok', auxiliary: true }),
      expect.objectContaining({ endpointId: 'go-1', state: 'ok', auxiliary: true }),
    ])
  } finally {
    aux1Release.resolve()
    aux2Release.resolve()
    try { await Promise.allSettled([aux1, aux2]) } finally { await host.close() }
  }
})

it('completes auxiliary after main is cancelled and clears both lanes cleanly on Flash reload', async () => {
  const gates = new Map<number, PromiseWithResolvers<void>>()
  const reached = new Map<number, PromiseWithResolvers<void>>()
  const gate = (i: number) => { let d = gates.get(i); if (!d) { d = Promise.withResolvers<void>(); gates.set(i, d) } return d }
  const hit = (i: number) => { let d = reached.get(i); if (!d) { d = Promise.withResolvers<void>(); reached.set(i, d) } return d }
  const host = await hostFixture(async ({ body }, index) => {
    hit(index).resolve()
    if (index === 0 || index === 1 || index === 3 || index === 4) await gate(index).promise
    return textReply(body.model, `reply-${index}`)
  })
  const pending: Promise<unknown>[] = []
  try {
    let flash = await host.ctx.plugin(Flash)
    await host.create('r6-clean')
    const service1 = host.ctx.get('smartFlashSubscriptions')!
    const go = { route: 'go', endpointId: 'go-1', provider: 'opencode-go', model: GO_MODEL }
    const ollama = { route: 'ollama', endpointId: 'ollama-1', provider: 'ollama-cloud', model: OLLAMA_MODEL }

    // Part 1: cancel main while auxiliary is in flight.
    const abortMain = new AbortController()
    service1.pick('r6-clean', 'go')
    const main1 = sendFull(host.ctx, 'r6-clean', { signal: abortMain.signal, text: 'cancel me' })
    pending.push(main1)
    await hit(0).promise

    service1.pick('r6-clean', 'ollama')
    const aux1 = sendFull(host.ctx, 'r6-clean', { purpose: 'r6-fixture-title', text: 'survive cancel' })
    pending.push(aux1)
    await hit(1).promise

    expect(service1.owns('opencode-go', GO_MODEL, 'r6-clean')).toBe(true)
    abortMain.abort(new Error('user cancelled main'))
    gate(0).resolve()
    const cancelled = await main1
    expect(cancelled.finish).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
    expect(service1.owns('opencode-go', GO_MODEL, 'r6-clean')).toBe(false)
    const afterCancel = service1.project!('r6-clean')
    expect(afterCancel).not.toHaveProperty('active')
    expect(afterCancel.lastReceipt).toMatchObject({ ...go, state: 'cancelled' })
    expect(afterCancel.auxiliary?.active).toMatchObject(ollama)

    // Auxiliary continues and completes normally.
    gate(1).resolve()
    const aux1Done = await aux1
    expect(aux1Done.finish).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(aux1Done.text).toBe('reply-1')
    const afterAux = service1.project!('r6-clean')
    expect(afterAux.lastReceipt).toMatchObject({ ...go, state: 'cancelled' })
    expect(afterAux.auxiliary).not.toHaveProperty('active')
    expect(afterAux.auxiliary?.lastReceipt).toMatchObject({ ...ollama, state: 'ok' })

    // Main lane is free again after cancellation.
    service1.pick('r6-clean', 'go')
    const main2 = await sendFull(host.ctx, 'r6-clean', { text: 'after cancel' })
    expect(main2.finish).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(main2.text).toBe('reply-2')

    // Part 2: Flash unload and reload while BOTH main and auxiliary are in flight.
    const mainUnload = sendFull(host.ctx, 'r6-clean', { text: 'during unload' })
    pending.push(mainUnload)
    await hit(3).promise
    service1.pick('r6-clean', 'ollama')
    const auxUnload = sendFull(host.ctx, 'r6-clean', { purpose: 'r6-fixture-title', text: 'aux during unload' })
    pending.push(auxUnload)
    await hit(4).promise

    await flash.dispose()
    expect(service1.owns('opencode-go', GO_MODEL, 'r6-clean')).toBe(false)
    expect(() => service1.view('r6-clean')).toThrow(SUBSCRIPTIONS_UNAVAILABLE)
    expect(() => service1.project!('r6-clean')).toThrow(SUBSCRIPTIONS_UNAVAILABLE)
    gate(3).resolve()
    gate(4).resolve()
    const [unloadedMain, unloadedAux] = await Promise.all([mainUnload, auxUnload])
    expect(unloadedMain.finish).not.toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(unloadedAux.finish).not.toMatchObject({ type: 'finish', reason: { kind: 'stop' } })

    // Reload Flash on the same host and session: both lanes start clean and succeed.
    flash = await host.ctx.plugin(Flash)
    const service2 = host.ctx.get('smartFlashSubscriptions')!
    expect(service2.project!('r6-clean')).toEqual({
      // 选过的线路留过重载；能同时跑几路只算选的那家。
      pick: 'ollama', picked: { at: expect.any(Number) }, meters: {}, lines: 3, accounts: expect.any(Array), subscriptionRoutes: ['go', 'ollama'], officialBalanceEnabled: false, officialBalanceServesT3: false,
    })
    expect(service2.owns('opencode-go', GO_MODEL, 'r6-clean')).toBe(false)
    const [reloadedMain, reloadedAux] = await Promise.all([
      sendFull(host.ctx, 'r6-clean', { text: 'reloaded main' }),
      sendFull(host.ctx, 'r6-clean', { purpose: 'r6-fixture-title', text: 'reloaded aux' }),
    ])
    expect(reloadedMain.finish).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(reloadedAux.finish).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    const finalProj = service2.project!('r6-clean')
    expect(finalProj).not.toHaveProperty('active')
    expect(finalProj.lastReceipt?.state).toBe('ok')
    expect(finalProj.auxiliary).not.toHaveProperty('active')
    expect(finalProj.auxiliary?.lastReceipt?.state).toBe('ok')
  } finally {
    for (const d of gates.values()) d.resolve()
    try { await Promise.allSettled(pending) } finally { await host.close() }
  }
})
